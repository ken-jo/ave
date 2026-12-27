import { closeProxyDoor, configureProxyDoor, dropProxyDoorConnections } from "../main/proxy-door.js";
import https from "node:https";
import { EnvHttpProxyAgent, setGlobalDispatcher, type Dispatcher } from "undici";
import { createNodeSecretEncryption } from "../data/node-secret-encryption.js";
import { sendWithDispatcherHandoff } from "../main/dispatcher-handoff.js";
import { createProviderTransport } from "../main/provider-transport.js";
import type { ProxySettingSource } from "./desktop-proxy.js";
import type { HostFetchTransport } from "../main/host-fetch-guard.js";
import type { HostResources } from "../main/host-resources.js";
import { ensureCorporateCaInjected } from "../main/corp-ca-runtime.js";
import { readPersistedCorpCaConfigSync } from "../main/persisted-corp-ca.js";
import { getRuntimeSensitiveKeyPaths, protectRuntimeSettingsPath } from "../permissions/sensitive-paths.js";
import { settingsFilePath } from "../data/settings-store.js";
import { openLocalityDecision, withLocalityDecision } from "../shared/local-path-io.js";
import type { BootHost } from "./host-runtime.js";

export interface NodeBootHostOptions extends HostResources {
  userDataPath: string;
  keyFilePath?: string;
}

/** A single-hop transport whose hook runs when the HTTP stack starts a send. */
export function createNodeHostFetchTransport(dispatcher: Dispatcher): HostFetchTransport {
  const transport = ((input, init) =>
    fetch(input, { ...init, redirect: "manual" })) as HostFetchTransport;
  transport.sendWithHandoff = (input, init, beforeSend) =>
    sendWithDispatcherHandoff(dispatcher, input, init, beforeSend);
  return transport;
}

/** Owns server egress and credentials for the lifetime of one host process. */
export async function createNodeBootHost(options: NodeBootHostOptions): Promise<BootHost> {
  const encryption = createNodeSecretEncryption(options.keyFilePath);
  withLocalityDecision(getRuntimeSensitiveKeyPaths, openLocalityDecision(options.resourcePath));
  await ensureCorporateCaInjected(readPersistedCorpCaConfigSync(options.userDataPath));
  const ca = https.globalAgent.options.ca;
  const dispatcher = new EnvHttpProxyAgent({
    ...(ca ? { connect: { ca }, requestTls: { ca }, proxyTls: { ca } } : {}),
  });
  // Share the configured proxy route; a failed proxy must not trigger a direct retry.
  setGlobalDispatcher(dispatcher);
  let proxySetting: ProxySettingSource | undefined;
  const providers = createProviderTransport({ proxySetting: () => proxySetting });
  const environmentFetch = createNodeHostFetchTransport(dispatcher);
  const manualFetch = providers.providerFetch("vendor") as HostFetchTransport;
  const manual = () => proxySetting?.get("upstreamProxy").mode === "manual";
  const networkFetch: typeof fetch = (input, init) => manual() ? manualFetch(input, init) : fetch(input, init);
  const singleHopNetworkFetch = ((input, init) =>
    manual() ? manualFetch(input, { ...init, redirect: "manual" }) : environmentFetch(input, init)) as HostFetchTransport;
  singleHopNetworkFetch.sendWithHandoff = (input, init, beforeSend) =>
    (manual() ? manualFetch : environmentFetch).sendWithHandoff(input, init, beforeSend);
  const host: BootHost = {
    execPath: process.execPath,
    userDataPath: options.userDataPath,
    resourcePath: options.resourcePath,
    isPackaged: options.isPackaged,
    systemLocale: Intl.DateTimeFormat().resolvedOptions().locale,
    encryption,
    networkFetch,
    singleHopNetworkFetch,
    providerFetch: providers.providerFetch,
    resolveProviderRoutes: providers.resolveProviderRoutes,
    followProxySetting: async (source) => {
      proxySetting = source;
      configureProxyDoor({ inUse: manual, routes: providers.resolveProviderRoutes });
      source.onChanged("upstreamProxy", () => { providers.invalidateRoutes(); dropProxyDoorConnections(); });
    },
    exit: (code) => process.exit(code),
    relaunch: () => { throw new Error("relaunch-unsupported"); },
    close: async () => { await Promise.all([dispatcher.destroy(), providers.close(), closeProxyDoor()]); },
  };
  const releaseSettingsPath = protectRuntimeSettingsPath(settingsFilePath(host.userDataPath), host.resourcePath);
  const close = host.close.bind(host);
  host.close = async () => {
    try { await close(); } finally { releaseSettingsPath(); }
  };
  return host;
}
