import { sha256Hex } from "../lib/hex-digest-equal.js";

/** Bind approval to the single-origin transport and host-owned request headers. */
export function agentPluginHttpLaunchFingerprint(componentDigest: string): string {
  return sha256Hex(`agent-plugin-streamable-http-v1\0${componentDigest}`);
}

const HOST_HTTP_HEADERS = new Set([
  "accept",
  "content-type",
  "mcp-method",
  "mcp-name",
  "mcp-protocol-version",
  "mcp-session-id",
]);

export function isHostMcpHttpHeader(name: string): boolean {
  const normalized = name.toLowerCase();
  return HOST_HTTP_HEADERS.has(normalized) || normalized.startsWith("mcp-param-");
}
