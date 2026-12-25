import { canonicalStringify } from "../shared/canonical-json.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { MCP_MAX_TOOLS_PER_SERVER } from "../shared/mcp-resource-bounds.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import type { McpServerApproval, McpServerConfig } from "./types.js";

export function validMcpRoute(config: McpServerConfig | Record<string, unknown>): boolean {
  return !("sandboxEnabled" in config) || config.transport === "stdio" && typeof config.sandboxEnabled === "boolean";
}

/** Credential rotation does not alter the launch identity that the user reviewed. */
export function userServerFingerprint(config: McpServerConfig): string {
  if (!validMcpRoute(config)) throw new Error("invalid-mcp-route: Invalid server confinement setting");
  const identity = config.transport === "stdio"
    ? { id: config.id, transport: config.transport, command: config.command, args: config.args, env: config.env, cwd: config.cwd,
      auth: config.auth, apiKeyEnv: config.apiKeyEnv,
      ...(config.sandboxEnabled === undefined ? {} : { sandboxEnabled: config.sandboxEnabled }) }
    : { id: config.id, transport: config.transport, url: config.url, headers: config.headers, oauth: config.oauth,
      auth: config.auth, apiKeyHeader: config.apiKeyHeader, allowPrivateNetworks: config.allowPrivateNetworks };
  return sha256Hex(canonicalStringify(identity));
}

export function userServerTrustSecretId(serverId: string): string {
  return `mcp.server.trust.${encodeURIComponent(serverId)}`;
}

/** This approval becomes effective only after policy admission and exact stored consent. */
export function userServerApproval(config: McpServerConfig): McpServerApproval {
  return {
    id: config.id,
    name: config.id,
    status: "approved",
    provenance: "user",
    userConfigFingerprint: userServerFingerprint(config),
    transport: config.transport,
    ...(config.transport === "stdio" ? { allowedCommands: [config.command], apiKeyEnv: config.apiKeyEnv }
      : { allowedUrls: [new URL(config.url).hostname], apiKeyHeader: config.apiKeyHeader }),
    requiredAuth: config.auth ?? "none",
    tlsRequired: config.transport === "http" && config.url.startsWith("https://"),
    allowedCapabilities: ["tools", "resources", "prompts"],
    maxTools: MCP_MAX_TOOLS_PER_SERVER,
    toolNamePrefix: `user_${sha256Hex(config.id).slice(0, 12)}`,
    connectionTimeoutMs: TOOL_TIMEOUT_POLICY.mcpRequestDefaultMs,
    maxConcurrentRequests: 4,
  };
}

/** The isolation choice belongs to the person, not to one version: a replaced definition keeps it, never its approval. */
export function withIsolationChoice(config: McpServerConfig, choice: boolean | undefined): McpServerConfig {
  return config.transport === "stdio" && choice !== undefined ? { ...config, sandboxEnabled: choice } : config;
}

/** Off was given to one program; a definition the install record did not write may name another. On is safe for any. */
export function removedIsolationChoice(removed: McpServerConfig, recorded: McpServerConfig | undefined): boolean | undefined {
  if (removed.sandboxEnabled !== false) return removed.sandboxEnabled;
  const { sandboxEnabled: _off, ...definition } = removed;
  return recorded && userServerFingerprint(definition) === userServerFingerprint(recorded) ? false : undefined;
}
