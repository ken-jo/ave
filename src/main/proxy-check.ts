// Asks a proxy for one tunnel and closes it: no request, no key, nothing reaches the target.
import http from "node:http";
import https from "node:https";
import { DEFAULT_API_ORIGINS } from "../shared/model-catalog/resolve.js";
import type { AppSettings } from "../data/settings-store.js";
import type { ProxyCheckResult } from "../shared/upstream-proxy.js";
import { isLoopbackAddress } from "../permissions/egress-relay/address-set.js";
import { basicAuthorization } from "../permissions/upstream-proxy.js";

const CHECK_TIMEOUT_MS = 15_000;

/** The server of the chosen model; a public address when the model runs on this computer or has no address of its own. */
export function proxyCheckTarget(llm: Pick<AppSettings["llm"], "provider" | "vendors">): string {
  const address = llm.vendors[llm.provider]?.baseUrl || DEFAULT_API_ORIGINS[llm.provider];
  if (address && URL.canParse(address)) {
    const { protocol, hostname, port } = new URL(address);
    if (protocol === "https:" && hostname !== "localhost" && !isLoopbackAddress(hostname.replace(/^\[|\]$/gu, ""))) return `${hostname}:${port || 443}`;
  }
  return "example.com:443";
}

export function checkProxy(
  proxy: { scheme: "http" | "https"; host: string; port: number },
  auth: { username: string; password: string } | undefined,
  target: string,
): Promise<ProxyCheckResult> {
  return new Promise((resolve) => {
    const request = (proxy.scheme === "https" ? https : http).request({
      method: "CONNECT", host: proxy.host, port: proxy.port, path: target, agent: false,
      headers: { host: target, ...(auth ? { "proxy-authorization": basicAuthorization(auth) } : {}) },
      ...(proxy.scheme === "https" && https.globalAgent.options.ca ? { ca: https.globalAgent.options.ca } : {}),
    });
    request.setTimeout(CHECK_TIMEOUT_MS, () => request.destroy(new Error("timed out")));
    request.once("connect", ({ statusCode = 0 }, socket) => {
      socket.on("error", () => undefined).destroy();
      if (statusCode === 407) resolve(auth ? "password-rejected" : "password-needed");
      else resolve(statusCode >= 200 && statusCode < 300 ? "ok" : "blocked");
    });
    request.once("error", () => resolve("unreachable"));
    request.end();
  });
}
