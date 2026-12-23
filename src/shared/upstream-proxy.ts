/** The one proxy setting for all of Ave's own traffic. Only host-renderer permission channels may change it; generic settings updates reject it and snapshots omit it. */

/** `system`: environment variables, else the OS settings. `manual`: {@link UpstreamProxySettings.manualUrl}. */
export type UpstreamProxyMode = "system" | "manual";

export const UPSTREAM_PROXY_MODES: readonly UpstreamProxyMode[] = ["system", "manual"];

export interface UpstreamProxySettings {
  mode: UpstreamProxyMode;
  /** Persist manual proxy URLs without credentials; move supplied credentials to the secret store. */
  manualUrl: string;
  /** Manual mode: hosts that skip the proxy, in NO_PROXY form (`.example.com, 10.0.0.0/8`). */
  bypass: string;
  /** Forward unresolved names only with explicit upstream trust; they remain unverified and conversation-scoped. */
  resolvesNames: boolean;
  /**
   * What the person had while this setting covered sandboxed commands only, until they saw that it covers everything now.
   * A stored setting without the field predates the change.
   */
  widenedFrom: "manual" | "off" | null;
}

export const DEFAULT_UPSTREAM_PROXY: UpstreamProxySettings = {
  mode: "system",
  manualUrl: "",
  bypass: "",
  resolvesNames: false,
  widenedFrom: null,
};

export const UPSTREAM_PROXY_CREDENTIALS_SECRET = "upstreamProxy.manualCredentials";

/** Diagnostics expose routes and credential presence, never credential values. */
export interface UpstreamProxyRouteView {
  kind: "direct" | "http" | "https";
  /** `host:port` of the proxy; absent for direct. */
  endpoint?: string;
  credentials?: boolean;
}

export type UpstreamProxySource =
  // No route was looked up; the refusal says why.
  | "none"
  | "manual"
  | "manual-bypass"
  | "environment"
  | "environment-bypass"
  | "system"
  | "system-unavailable";

export interface UpstreamProxyDiagnostic {
  url: string;
  source: UpstreamProxySource;
  /** The environment variable that decided it (`source: "environment"`), by name only. */
  envVar?: string;
  routes: UpstreamProxyRouteView[];
  /** Entries passed over (a SOCKS proxy, a malformed entry), credentials removed. */
  skipped: string[];
  refusal?: string;
}

export interface UpstreamProxyView {
  settings: UpstreamProxySettings;
  hasCredentials: boolean;
  /** The stored user name, never the password. */
  username?: string;
  /** The proxy refused the stored password, so nothing sends it until it is replaced or a check succeeds. */
  passwordHeldBack?: true;
  diagnostic: UpstreamProxyDiagnostic;
}

export interface UpstreamProxyPatch {
  mode?: UpstreamProxyMode;
  /** May carry `user:pass@`; the credentials are moved to the secret store. */
  manualUrl?: string;
  bypass?: string;
  resolvesNames?: boolean;
  /** Empty removes the stored user name and password. */
  username?: string;
  /** Left out: the stored password stays. */
  password?: string;
  clearCredentials?: boolean;
  /** The person saw that the setting covers everything now. */
  acknowledgeWidened?: true;
  /** Test these values and store nothing. */
  checkOnly?: true;
}

/** `blocked`: the proxy answered but does not connect to the tested address. */
export type ProxyCheckResult = "ok" | "blocked" | "unreachable" | "password-needed" | "password-rejected";
