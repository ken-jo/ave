import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import type { McpServerConfig } from "./types.js";
import { userServerFingerprint, validMcpRoute } from "./user-server-trust.js";

export function normalizedServers(document: unknown): McpServerConfig[] {
  const servers = (document as { servers?: McpServerConfig[] } | null)?.servers;
  if (!Array.isArray(servers)) throw new Error("Expected an MCP servers array");
  const ids = new Set<string>();
  for (const config of servers) {
    const legacy = config as Partial<McpServerConfig>;
    if (!legacy.transport) Object.assign(config, { transport: legacy.command ? "stdio" : "http" });
    if (!validMcpRoute(config)) throw new Error("invalid-mcp-route: Invalid server confinement setting");
    if (ids.has(config.id)) throw new Error("Duplicate MCP server identifier");
    ids.add(config.id);
  }
  return servers;
}

/** Pin the file across a deferred answer or an asynchronous credential transaction. */
export function bindConfigRevision(path: string): () => void {
  const revision = () => {
    const input = readAveHomeInputSync(path);
    if (input.status === "untrusted") throw new Error("mcp-trust-stale: Untrusted server configuration");
    return input.status === "trusted" ? sha256Hex(input.bytes) : undefined;
  };
  const expected = revision();
  return () => {
    if (revision() !== expected) throw new Error("mcp-trust-stale: Server configuration changed");
  };
}

export function assertServerCurrent(path: string, expected: McpServerConfig): void {
  const input = readAveHomeInputSync(path);
  const found = input.status === "trusted" && normalizedServers(JSON.parse(input.bytes.toString("utf8")))
    .find(server => server.id === expected.id);
  if (!found || userServerFingerprint(found) !== userServerFingerprint(expected)) {
    throw new Error("mcp-trust-stale: Server configuration changed");
  }
}
