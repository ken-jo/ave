// Applies the proxy variables to the app's own session, in the order the sandbox and the model calls use: variables first, then the computer's settings.
// Browser tabs, sign-in windows and MCP apps have their own sessions and keep the computer's settings.
import type { ProxyConfig, Session } from "electron";
import { isIP } from "node:net";
import { createLogger } from "../lib/logger.js";
import { environmentNoProxy, environmentProxyConfigured, environmentProxyFor, noProxyEntries, parseProxyUrl, proxyOrigin, withoutAllProxy } from "../permissions/upstream-proxy.js";

const log = createLogger("proxy");

// An unusable variable must fail, not fall back to a direct connection: this reserved name never resolves.
const UNUSABLE_PROXY = "http://proxy.invalid:1";

// Chromium matches a bare name exactly, NO_PROXY also means its subdomains.
export function chromiumBypassRules(list: string): string {
  return noProxyEntries(list).flatMap((entry) => {
    if (entry.includes("/")) return [entry];
    if (isIP(entry) === 6) return [`[${entry}]`];
    if (isIP(entry) === 4) return [entry];
    const domain = entry.replace(/\.$/u, "").replace(/^\./u, "");
    return /^[\w.-]+$/u.test(domain) ? [domain, `*.${domain}`] : [];
  }).join(",");
}

export interface EnvironmentProxy {
  // Absent when the computer's settings stay in place.
  config?: ProxyConfig;
  // Reasons for the log; they name the variable, never its value.
  warnings: string[];
}

export function environmentSessionProxy(processEnv: NodeJS.ProcessEnv): EnvironmentProxy | undefined {
  const env = withoutAllProxy(processEnv);
  if (!environmentProxyConfigured(env)) return undefined;
  const bypass = environmentNoProxy(env);
  if (bypass === "*") return { config: { mode: "direct" }, warnings: [] };
  // The session cannot use these variables, and applying them would only stop requests that work through the computer's settings.
  const unusable = (["http", "https"] as const).flatMap((scheme) => {
    const chosen = environmentProxyFor(env, scheme);
    const parsed = chosen && parseProxyUrl(chosen.value);
    if (!chosen || !parsed) return [];
    if (!parsed.ok) return parsed.reason === "socks" ? [`${chosen.name} is a SOCKS proxy, which Ave does not support`] : [];
    return parsed.auth ? [`${chosen.name} carries a password, which only model calls can send`] : [];
  });
  if (unusable.length > 0) {
    return { warnings: unusable.map((reason) => `${reason}; requests other than model calls keep the computer's proxy settings`) };
  }
  const warnings: string[] = [];
  const rules = (["http", "https"] as const).flatMap((scheme) => {
    const chosen = environmentProxyFor(env, scheme);
    if (!chosen) return [];
    const parsed = parseProxyUrl(chosen.value);
    if (!parsed.ok) {
      warnings.push(`${chosen.name} is not a usable proxy URL; requests that need it fail`);
      return [`${scheme}=${UNUSABLE_PROXY}`];
    }
    return [`${scheme}=${proxyOrigin(parsed)}`];
  });
  return {
    config: { mode: "fixed_servers", proxyRules: rules.join(";"), proxyBypassRules: chromiumBypassRules(bypass) },
    warnings: [...new Set(warnings)],
  };
}

export async function applyEnvironmentProxy(session: () => Pick<Session, "setProxy">, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const proxy = environmentSessionProxy(env);
  if (!proxy) return;
  for (const warning of proxy.warnings) log.warn(warning);
  if (proxy.config) await session().setProxy(proxy.config);
}
