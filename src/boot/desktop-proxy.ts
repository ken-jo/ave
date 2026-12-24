// Puts the proxy setting on every Electron session and answers a proxy that asks for the stored password.
import type { AuthInfo, ProxyConfig, Session } from "electron";
import { createLogger } from "../lib/logger.js";
import { canonicalRelayHost } from "../permissions/egress-relay/destination.js";
import {
  basicAuthorization, markProxyCredentialsRejected, onProxyCredentialsRejected, parseProxyUrl, proxyCredentialsRejected, proxyOrigin, readProxyCredentials,
  type UpstreamProxySettingsSource,
} from "../permissions/upstream-proxy.js";
import { errorMessage } from "../shared/error-message.js";
import { chromiumBypassRules } from "./desktop-environment-proxy.js";
import { proxyPasswordError } from "../main/provider-transport.js";

const log = createLogger("proxy");

type ProxySession = Pick<Session, "setProxy" | "closeAllConnections" | "clearAuthCache">;
export type ProxySettingSource = UpstreamProxySettingsSource & { onChanged(key: "upstreamProxy", listener: () => void): () => void };
type LoginAnswer = (username?: string, password?: string) => void;
/** What a request needs to sign in to the proxy. */
export interface LoginRequest { on(event: "login", listener: (auth: AuthInfo, answer: LoginAnswer) => void): unknown }

export class DesktopProxy {
  private readonly sessions = new Set<ProxySession>();
  /** Sessions with a proxy of their own. Held, so that Electron does not hand out a new object for one of them. */
  private readonly own = new Set<ProxySession>();
  private source: ProxySettingSource | undefined;
  private config: ProxyConfig | undefined;
  private applied: string | undefined;
  private onRouteChange: () => void = () => undefined;
  private applying: Promise<void> = Promise.resolve();
  /** Counts the times the sessions forgot their sign-ins; a sign-in belongs to one of them. */
  version = 0;

  /** `environmentConfig`: what the default session uses while the setting follows the computer. */
  constructor(private readonly defaultSession: () => ProxySession, private readonly environmentConfig: () => ProxyConfig | undefined) {}

  setting(): ProxySettingSource | undefined {
    return this.source;
  }

  /** Called for every session as Electron creates it. Electron applies the proxy a moment later: when 16 or more sessions were made at once, some first requests were still tried without it. */
  addSession(session: ProxySession): void {
    if (this.own.has(session)) return;
    this.sessions.add(session);
    if (this.config) void session.setProxy(this.config).catch((error: unknown) => log.error("a session did not take the proxy setting: %s", errorMessage(error)));
  }

  /** For a session whose proxy is not the person's to choose. The setting and its later changes leave it alone. */
  async setOwnProxy(session: ProxySession, config: ProxyConfig): Promise<void> {
    this.own.add(session);
    this.sessions.delete(session);
    await session.setProxy(config);
  }

  /** Applies the stored setting now and again on every change. Resolves once every session uses it. */
  async follow(source: ProxySettingSource, onChange: () => void, onRouteChange: () => void = () => undefined): Promise<void> {
    this.onRouteChange = onRouteChange;
    this.source = source;
    // Chromium would go on sending the refused password from every session that signed in with it.
    onProxyCredentialsRejected(() => {
      this.version += 1;
      for (const session of new Set([this.defaultSession(), ...this.sessions])) {
        void session.clearAuthCache().catch((error: unknown) => log.error("a session kept the refused proxy password: %s", errorMessage(error)));
      }
    });
    source.onChanged("upstreamProxy", () => {
      onChange();
      void this.applyNext().catch((error: unknown) => log.error("the proxy setting could not be applied: %s", errorMessage(error)));
    });
    await this.applyNext();
  }

  /** One change after the other, so the last one saved is the one that stays. */
  private applyNext(): Promise<void> {
    this.applying = this.applying.catch(() => undefined).then(() => this.apply());
    return this.applying;
  }

  private async apply(): Promise<void> {
    const setting = this.source?.get("upstreamProxy");
    const wanted = JSON.stringify([setting?.mode, setting?.manualUrl, setting?.bypass, await this.credentials()]);
    // Other parts of the setting must not cut open connections.
    if (wanted === this.applied) return;
    this.onRouteChange();
    const previous = this.config;
    this.version += 1;
    this.config = this.manualConfig();
    // Following the computer from the start is what the sessions already do.
    if (!previous && !this.config) {
      this.applied = wanted;
      return;
    }
    const { config } = this;
    const fallback = this.defaultSession();
    await Promise.all([...new Set([fallback, ...this.sessions])].map(async (session) => {
      await session.setProxy(config ?? (session === fallback ? this.environmentConfig() : undefined) ?? { mode: "system" });
      // A kept connection or a remembered sign-in would still use the earlier proxy.
      await Promise.all([session.closeAllConnections(), session.clearAuthCache()]);
    }));
    this.applied = wanted;
  }

  private manualProxy() {
    const setting = this.source?.get("upstreamProxy");
    if (setting?.mode !== "manual") return undefined;
    const parsed = parseProxyUrl(setting.manualUrl);
    return { setting, parsed: parsed.ok ? parsed : undefined };
  }

  private manualConfig(): ProxyConfig | undefined {
    const manual = this.manualProxy();
    if (!manual) return undefined;
    if (manual.setting.bypass.trim() === "*") return { mode: "direct" };
    return {
      mode: "fixed_servers",
      // An unreadable stored address must fail, not connect directly: this reserved name never resolves.
      proxyRules: manual.parsed ? proxyOrigin(manual.parsed) : "http://proxy.invalid:1",
      proxyBypassRules: chromiumBypassRules(manual.setting.bypass),
    };
  }

  /** The manual proxy when `auth` is its question; nobody else gets the password. */
  private asks(auth: Pick<AuthInfo, "isProxy" | "host" | "port">) {
    const proxy = auth.isProxy ? this.manualProxy()?.parsed : undefined;
    const host = auth.host.replace(/^\[|\]$/gu, "");
    return proxy && proxy.port === auth.port && proxy.host === (canonicalRelayHost(host) ?? host) ? proxy : undefined;
  }

  async credentials(): Promise<{ username: string; password: string } | undefined> {
    const manual = this.manualProxy();
    if (!manual?.parsed) return undefined;
    const stored = this.source ? await readProxyCredentials(this.source) : null;
    return stored?.origin === proxyOrigin(manual.parsed) ? stored : undefined;
  }

  /**
   * Answers a proxy's question once per request. `repeated`: the same request already carried the password, so the proxy refused it.
   * False when the question is not the manual proxy's; the caller then leaves Chromium's own behaviour.
   */
  answer(auth: Pick<AuthInfo, "isProxy" | "host" | "port">, repeated: boolean, respond: LoginAnswer, refused?: (error: Error) => void): boolean {
    const proxy = this.asks(auth);
    if (!proxy) return false;
    void this.credentials().catch(() => undefined).then((credentials) => {
      if (credentials && repeated) markProxyCredentialsRejected(proxy.host, proxy.port, basicAuthorization(credentials));
      if (credentials && !proxyCredentialsRejected(proxy.host, proxy.port, credentials)) {
        respond(credentials.username, credentials.password);
        return;
      }
      respond();
      refused?.(proxyPasswordError(proxyOrigin(proxy), credentials !== undefined));
    });
    return true;
  }

  /** The password a session remembered was refused; answers with the readable error. */
  async rejectRemembered(): Promise<Error | undefined> {
    const proxy = this.manualProxy()?.parsed;
    const credentials = await this.credentials();
    if (!proxy || !credentials) return undefined;
    markProxyCredentialsRejected(proxy.host, proxy.port, basicAuthorization(credentials));
    return proxyPasswordError(proxyOrigin(proxy), true);
  }

  /** Lets one request sign in; `refused` gets a readable error when the proxy does not let it through. */
  attach(request: LoginRequest, refused: (error: Error) => void, onAsked?: () => void): void {
    let asked = 0;
    request.on("login", (auth, respond) => {
      asked += 1;
      if (this.answer(auth, asked > 1, respond, refused)) onAsked?.();
      else respond();
    });
  }
}
