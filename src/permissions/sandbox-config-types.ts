// Portions derived from @anthropic-ai/sandbox-runtime (Apache-2.0) and modified; see THIRD-PARTY-NOTICES.
import type { IncomingHttpHeaders } from "node:http";

type RequestDecision = {
  action: "allow" | "deny";
  reason?: string;
  status?: number;
  mark?: string;
  removeHeaders?: string[];
  setHeaders?: [string, string][];
  onResponse?: (status: number, headers: IncomingHttpHeaders) => void;
};

type RequestInfo = {
  scheme?: "http" | "https";
  sni?: string;
  unshownBody?: () => Promise<boolean>;
  target?: { host: string; port: number };
  requestTarget?: string;
  normalizedRequestTarget?: string;
  requestTargetIsAmbiguous?: boolean;
  rawHeaders?: string[];
};

type FilterRequestCallback = (request: Request, info?: RequestInfo) => Promise<RequestDecision>;

export type NetworkConfig = {
  allowedDomains: string[];
  deniedDomains: string[];
  httpProxyPort?: number | undefined;
  socksProxyPort?: number | undefined;
  allowUnixSockets?: string[] | undefined;
  allowAllUnixSockets?: boolean | undefined;
  allowLocalBinding?: boolean | undefined;
  allowMachLookup?: string[] | undefined;
  deniedDomainReasons?: Record<string, string> | undefined;
  strictAllowlist?: boolean | undefined;
  deniedResolvedAddresses?: string[] | undefined;
  mitmProxy?: { socketPath: string; domains: string[] } | undefined;
  filterRequest?: FilterRequestCallback | undefined;
  allowPlaintextHeaderSet?: boolean | undefined;
  stripResponseHeaders?: string[] | undefined;
  refuseOpaqueTunnels?: boolean | undefined;
  requireHostMatch?: boolean | undefined;
  ambiguousRequestTarget?: "normalize" | "refuse" | "asSpelled" | undefined;
  tlsTerminate?: {
    caCertPath?: string | undefined;
    caKeyPath?: string | undefined;
    excludeDomains?: string[] | undefined;
    extraCaCertPaths?: string[] | undefined;
    maxTunnels?: number | undefined;
    handshakeTimeoutMs?: number | undefined;
  } | undefined;
  parentProxy?: {
    http?: string | undefined;
    https?: string | undefined;
    noProxy?: string | undefined;
    resolvesNames?: boolean | undefined;
  } | undefined;
};

export type FilesystemPathEntry = string | { path: string; literal: true };

export type FilesystemConfig = {
  denyRead: FilesystemPathEntry[];
  allowWrite: FilesystemPathEntry[];
  denyWrite: FilesystemPathEntry[];
  allowGitConfig?: boolean | undefined;
  disabled?: boolean | undefined;
  allowRead?: FilesystemPathEntry[] | undefined;
};

export type WindowsConfig = {
  admittedEntriesOnly?: boolean | undefined;
  sandboxUser?: string | undefined;
  sublayerGuid?: string | undefined;
  wfpSublayerGuid?: string | undefined;
  proxyPortRange?: [number, number] | undefined;
};

type CredentialSource = {
  mode: "deny" | "mask";
  extract?: string | undefined;
  onExtractNoMatch?: "error" | "warn" | "deny" | undefined;
  decode?: "jwt" | undefined;
  maskClaims?: string[] | undefined;
  maskDuplicates?: boolean | undefined;
  injectHosts?: string[] | undefined;
};

export type SandboxRuntimeConfig = {
  network: NetworkConfig;
  filesystem: FilesystemConfig;
  windows?: WindowsConfig | undefined;
  seccomp?: { applyPath?: string | undefined; argv0?: string | undefined } | undefined;
  allowPty?: boolean | undefined;
  enableWeakerNetworkIsolation?: boolean | undefined;
  allowAppleEvents?: boolean | undefined;
  javaAgentJarPath?: string | undefined;
  credentials?: {
    files?: (CredentialSource & { path: string })[] | undefined;
    envVars?: (CredentialSource & { name: string })[] | undefined;
    allowPlaintextInject?: boolean | undefined;
    awsPairs?: {
      accessKeyIdVar: string;
      secretAccessKeyVar: string;
      sessionTokenVar?: string | undefined;
    }[] | undefined;
    sigv4?: {
      streaming?: "passthrough" | "deny" | undefined;
      presigned?: "passthrough" | "deny" | undefined;
      sigv4a?: "passthrough" | "deny" | undefined;
    } | undefined;
  } | undefined;
  ignoreViolations?: Record<string, string[]> | undefined;
  enableWeakerNestedSandbox?: boolean | undefined;
  allowNestedUserNamespaces?: boolean | undefined;
  ripgrep?: { command: string; args?: string[] | undefined; argv0?: string | undefined } | undefined;
  mandatoryDenySearchDepth?: number | undefined;
  bwrapPath?: string | undefined;
  socatPath?: string | undefined;
  git?: { safeDirectories: string[] } | undefined;
};

export interface WindowsAdmission {
  kind: "file" | "dir" | "missing";
  volumeSerial?: string;
  fileId?: string;
}

export interface AdmittedWindowsEntry {
  readonly path: string;
  readonly literal: true;
  readonly admitted: Readonly<WindowsAdmission>;
}

type SandboxAskIdentity = {
  attributionKey: string | undefined;
  // A username supplies a client-chosen label. A listener binds it to an invocation.
  identity: "listener" | "username";
  // The connection that both phases of one decision belong to.
  connection?: object;
};

export type SandboxAskContext =
  | (SandboxAskIdentity & { phase: "name" })
  | (SandboxAskIdentity & {
    phase: "resolved";
    addresses: readonly string[];
    resolution: "pinned" | "upstream";
  });

// Only true allows. A denial marked unattributed omits the attribution key.
export type SandboxAskCallback = (
  destination: { host: string; port: number | undefined },
  context?: SandboxAskContext,
) => Promise<boolean | { allow: false; reason: string; unattributed?: true }>;

type ParentProxyRoute =
  | { kind: "direct" }
  | {
    kind: "http" | "https";
    host: string;
    port: number;
    auth?: { username: string; password: string };
    resolvesNames?: boolean;
  };

export type ParentProxyRouter = ((destination: {
  host: string;
  port: number;
  scheme: "http" | "https";
}) => Promise<{ routes: readonly ParentProxyRoute[]; reason?: string }>) & {
  generation?: () => number;
  decisionClass?: (host: string, addresses: readonly string[], resolution: "pinned" | "upstream") => string;
};
