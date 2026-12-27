// Asks a proxy for one tunnel. The check closes it: no request, no key, nothing reaches the target.
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import { DEFAULT_API_ORIGINS } from "../shared/model-catalog/resolve.js";
import type { AppSettings } from "../data/settings-store.js";
import type { ProxyCheckResult } from "../shared/upstream-proxy.js";
import { isLoopbackAddress } from "../permissions/egress-relay/address-set.js";
import { basicAuthorization } from "../permissions/upstream-proxy.js";

export const TUNNEL_TIMEOUT_MS = 15_000;

/** The server of the chosen model; a public address when the model runs on this computer or has no address of its own. */
export function proxyCheckTarget(llm: Pick<AppSettings["llm"], "provider" | "vendors">): string {
  const address = llm.vendors[llm.provider]?.baseUrl || DEFAULT_API_ORIGINS[llm.provider];
  if (address && URL.canParse(address)) {
    const { protocol, hostname, port } = new URL(address);
    if (protocol === "https:" && hostname !== "localhost" && !isLoopbackAddress(hostname.replace(/^\[|\]$/gu, ""))) return `${hostname}:${port || 443}`;
  }
  return "example.com:443";
}

interface ProxyAddress { scheme: "http" | "https"; host: string; port: number }

/** Asks `proxy` for a tunnel to `target` once. The caller owns the socket, whatever the status. */
export function requestTunnel(
  proxy: ProxyAddress, auth: { username: string; password: string } | undefined, target: string, signal?: AbortSignal,
): Promise<{ status: number; socket: Duplex; head: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = (proxy.scheme === "https" ? https : http).request({
      method: "CONNECT", host: proxy.host, port: proxy.port, path: target, agent: false, signal,
      headers: { host: target, ...(auth ? { "proxy-authorization": basicAuthorization(auth) } : {}) },
      ...(proxy.scheme === "https" && https.globalAgent.options.ca ? { ca: https.globalAgent.options.ca } : {}),
    });
    request.setTimeout(TUNNEL_TIMEOUT_MS, () => request.destroy(new Error("timed out")));
    request.once("connect", ({ statusCode = 0 }, socket, head) => {
      socket.setTimeout(0);
      socket.on("error", () => socket.destroy());
      resolve({ status: statusCode, socket, head });
    });
    request.once("error", reject);
    request.end();
  });
}

export async function checkProxy(
  proxy: ProxyAddress, auth: { username: string; password: string } | undefined, target: string,
): Promise<ProxyCheckResult> {
  try {
    const { status, socket } = await requestTunnel(proxy, auth, target);
    socket.destroy();
    if (status === 407) return auth ? "password-rejected" : "password-needed";
    return status >= 200 && status < 300 ? "ok" : "blocked";
  } catch {
    return "unreachable";
  }
}
