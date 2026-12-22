import { isDeepStrictEqual } from "node:util";
import { join, resolve } from "node:path";
import { aveHome } from "../shared/ave-home.js";
import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { isRecord } from "../shared/is-record.js";
import type { McpServerConfig } from "./types.js";
import { userServerFingerprint, validMcpRoute } from "./user-server-trust.js";

export interface McpPackageRevision {
  record: unknown;
  /** An immutable directory under the MCP store. Absent for config-only or legacy payloads. */
  payload?: string;
  /** Older unbound records are retained as evidence and cannot authorize a launch. */
  launchFingerprint?: string;
}

export interface McpSelection {
  credentials: Record<string, string>;
  packages: Record<string, McpPackageRevision>;
  legacyRetirement?: {
    recordsDigest?: string;
    credentials: Record<string, string>;
  };
}

const REVISION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const MCP_PAYLOAD_PREFIX = "marketplace-payload-";

export function isMcpPayloadRevision(name: string): boolean {
  return name.startsWith(MCP_PAYLOAD_PREFIX) && REVISION.test(name.slice(MCP_PAYLOAD_PREFIX.length));
}

export function mcpSelectionPath(home: string): string {
  return join(home, "mcp", "servers.json");
}

export function usesWindowsMcpSelection(path: string): boolean {
  return process.platform === "win32" && resolve(path).toLowerCase() === resolve(mcpSelectionPath(aveHome())).toLowerCase();
}

export function parseMcpSelection(value: unknown): McpSelection | undefined {
  if (!isRecord(value) || value.version === undefined) return undefined;
  if (value.version !== 2 || !Array.isArray(value.servers) || !isRecord(value.credentials) || !isRecord(value.packages)) {
    throw new Error("Invalid MCP selection file");
  }
  const ids = new Set(value.servers.map((server: unknown) => {
    if (!isRecord(server) || typeof server.id !== "string" || server.apiKey !== undefined || !validMcpRoute(server)) {
      throw new Error("Invalid selected MCP server");
    }
    return server.id;
  }));
  if (ids.size !== value.servers.length) throw new Error("Duplicate selected MCP server");
  const credentials = Object.create(null) as McpSelection["credentials"];
  for (const [key, revision] of Object.entries(value.credentials)) {
    if (typeof revision !== "string" || !REVISION.test(revision)) throw new Error("Invalid MCP credential revision");
    credentials[key] = revision;
  }
  const packages = Object.create(null) as McpSelection["packages"];
  for (const [id, entry] of Object.entries(value.packages)) {
    if (!ids.has(id) || !isRecord(entry) || !isRecord(entry.record) || entry.record.name !== id) throw new Error("Invalid selected MCP package");
    const payload = entry.payload;
    const backupPrefix = `.${id}.old-`;
    if (payload !== undefined && (typeof payload !== "string" || !(
      isMcpPayloadRevision(payload)
      || /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id) && payload.toLowerCase().startsWith(backupPrefix.toLowerCase()) && REVISION.test(payload.slice(backupPrefix.length))
    ))) throw new Error("Invalid selected MCP payload path");
    const launchFingerprint = entry.launchFingerprint;
    if (launchFingerprint !== undefined && (typeof launchFingerprint !== "string" || !/^[0-9a-f]{64}$/u.test(launchFingerprint))) {
      throw new Error("Invalid selected MCP package launch fingerprint");
    }
    packages[id] = { record: entry.record, payload, launchFingerprint };
  }
  if (value.legacyRetirement === undefined) return { credentials, packages };
  const input = value.legacyRetirement;
  if (!isRecord(input) || !isRecord(input.credentials)
    || (input.recordsDigest !== undefined && (typeof input.recordsDigest !== "string" || !/^[0-9a-f]{64}$/u.test(input.recordsDigest)))) {
    throw new Error("Invalid MCP legacy retirement evidence");
  }
  const retired = Object.create(null) as Record<string, string>;
  for (const [key, revision] of Object.entries(input.credentials)) {
    if (!/^mcp\.server\.(?:apiKey|trust)\.[^\s]+$/u.test(key) || typeof revision !== "string" || !REVISION.test(revision)) {
      throw new Error("Invalid MCP legacy credential retirement identity");
    }
    retired[key] = revision;
  }
  return { credentials, packages, legacyRetirement: { recordsDigest: input.recordsDigest, credentials: retired } };
}

export async function readMcpSelection(path: string, expected?: McpServerConfig): Promise<McpSelection | undefined> {
  return readMcpSelectionSync(path, expected);
}

export function readMcpSelectionSync(path: string, expected?: McpServerConfig): McpSelection | undefined {
  const input = readAveHomeInputSync(path);
  if (input.status === "untrusted") throw new Error("MCP selection is waiting for review");
  if (input.status === "absent") {
    if (expected) throw new Error("MCP configuration is no longer selected");
    return undefined;
  }
  const document = JSON.parse(input.bytes.toString("utf8"));
  const selection = parseMcpSelection(document);
  if (expected) {
    const current = selection && (document.servers as McpServerConfig[]).find(({ id }) => id === expected.id);
    const { apiKey: _key, ...safe } = expected;
    if (!current || !isDeepStrictEqual(current, JSON.parse(JSON.stringify(safe)))
      || mcpLaunchFingerprint(current) !== mcpLaunchFingerprint(expected)) throw new Error("MCP configuration is no longer selected");
  }
  return selection;
}

export function mcpSelectedCredentialKey(logicalKey: string, revision: string): string {
  return `mcp.selected.${revision}.${logicalKey}`;
}

export function mcpLaunchFingerprint(config: McpServerConfig): string {
  if (config.transport !== "http" || !config.headers) return userServerFingerprint(config);
  // HTTP applies headers case-insensitively, with the last duplicate taking effect.
  const headers = Object.fromEntries(Object.entries(config.headers).map(([name, value]) => [name.toLowerCase(), value]));
  return userServerFingerprint({ ...config, headers });
}

export function mcpPackageLaunchFingerprint(config: McpServerConfig, { record, payload }: McpPackageRevision): string {
  return sha256Hex(canonicalStringify([mcpLaunchFingerprint(config), record, payload ?? null]));
}

export function selectedMcpPackageMatchesLaunch(selection: McpSelection, config: McpServerConfig): boolean {
  const selected = selection.packages[config.id];
  return !selected || selected.launchFingerprint === mcpPackageLaunchFingerprint(config, selected);
}

export function bindSelectedMcpApiKey(config: McpServerConfig, apiKey: string): string {
  return JSON.stringify({ version: 1, launchFingerprint: mcpLaunchFingerprint(config), apiKey });
}

export function readBoundSelectedMcpApiKey(config: McpServerConfig, value: string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { return null; }
  if (!isRecord(parsed) || parsed.version !== 1 || parsed.launchFingerprint !== mcpLaunchFingerprint(config)
    || typeof parsed.apiKey !== "string" || !parsed.apiKey) return null;
  return parsed.apiKey;
}
