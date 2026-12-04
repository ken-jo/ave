import { isIP } from "node:net";
import { mcpDiagnosticSubject, requireMcpSubject } from "../shared/agent-plugin-mcp-diagnostic.js";
import { isLoopbackUrlHostname } from "../shared/loopback-url.js";
import packageSchema from "../../schemas/marketplace/package.schema.json" with { type: "json" };
import { isRecord } from "../shared/is-record.js";
import * as Ajv2020Module from "ajv/dist/2020.js";
import portableMcpSchema from "../../schemas/agent-plugins-mcp.schema.json" with { type: "json" };
import { isSafeMcpEnvironmentName, HTTP_HEADER_NAME_RE, MAX_NAME_LEN, RESERVED_HEADERS } from "./safe-names.js";
import { parseStrictJson } from "../marketplace/catalog/strict-json.js";
import type { AjvCtor } from "../plugins/config-schema.js";
import { portableLauncherLiteralIndexes } from "./portable-launcher.js";
import { parseBundledMcpUrl } from "./bundled-mcp-url.js";
import { isHostMcpHttpHeader } from "./agent-plugin-http.js";

interface PortableStdioServer {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

interface PortableHttpServer {
  type: "streamable-http";
  url: string;
  headers?: Record<string, string>;
}

type PortableMcpServer = PortableStdioServer | PortableHttpServer;
type PortableMcpDeclaration = PortableMcpServer | (Omit<PortableHttpServer, "type"> & { type: "sse" });

export interface PortableMcpDocument {
  $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
  mcpServers: Record<string, PortableMcpServer>;
}

export type BundledMcpAuth = Record<string, { auth: "api-key"; apiKeyEnv?: string; apiKeyHeader?: string }>;

export type StaticBundledMcpServer =
  | { transport: "stdio"; command: string; args?: string[]; env?: Record<string, string>; cwd: string; auth?: "api-key"; apiKeyEnv?: string }
  | { transport: "http"; url: string; headers?: Record<string, string>; auth?: "api-key"; apiKeyHeader?: string };

export type StaticBundledMcp = Record<string, StaticBundledMcpServer>;
type StaticBundledHttpServer = Extract<StaticBundledMcpServer, { transport: "http" }>;

const Ajv2020 = ((Ajv2020Module as unknown as { default?: unknown }).default ?? Ajv2020Module) as AjvCtor;
const ajv = new Ajv2020({ strict: true, allErrors: true });
const SCHEMA = portableMcpSchema.$id as PortableMcpDocument["$schema"];
const NEXT_SCHEMA = "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json";
const SERVER_LIMIT = packageSchema.definitions.agentPluginComponents.properties.mcpServers.maxProperties;
ajv.addSchema(portableMcpSchema);
const validateEntry = ajv.compile({ $ref: `${SCHEMA}#/$defs/server` });

type EntryFailure = { name: string; ordinal: number; reason: "invalid-server" | "unsupported-transport" | "invalid-auth"; message: string };
type EnvelopeFailure = { reason: "invalid-document" | "version-mismatch" | "unsupported-version" | "server-limit"; message: string };

function envelope(value: unknown): { ok: true; servers: Record<string, unknown> } | { ok: false; failure: EnvelopeFailure } {
  if (!isRecord(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "$schema")
    || typeof value.$schema !== "string" || !Object.hasOwn(value, "mcpServers") || !isRecord(value.mcpServers)) {
    return { ok: false, failure: { reason: "invalid-document", message: "Invalid MCP document envelope" } };
  }
  if (value.$schema === NEXT_SCHEMA) return { ok: false, failure: { reason: "version-mismatch", message: "MCP schema version differs from the manifest" } };
  if (value.$schema !== SCHEMA) return { ok: false, failure: { reason: "unsupported-version", message: "Unsupported MCP schema version" } };
  if (Object.keys(value.mcpServers).length > SERVER_LIMIT) {
    return { ok: false, failure: { reason: "server-limit", message: "MCP server count exceeds the package limit" } };
  }
  return { ok: true, servers: value.mcpServers };
}

function readEnvelope(bytes: Buffer | string): ReturnType<typeof envelope> {
  let value: unknown;
  try {
    value = parseStrictJson(Buffer.isBuffer(bytes) ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : bytes, { inertPrototypeKeys: true });
  } catch {
    return { ok: false, failure: { reason: "invalid-document", message: "Invalid MCP JSON document" } };
  }
  return envelope(value);
}

function readEntries(servers: Record<string, unknown>) {
  const accepted = Object.create(null) as PortableMcpDocument["mcpServers"];
  const failures: EntryFailure[] = [];
  const names = Object.keys(servers).sort();
  for (const [index, name] of names.entries()) {
    const server = servers[name];
    const ordinal = index + 1;
    if (!validateEntry(server) || !SERVER_NAME.test(name) || name.trim() !== name) {
      failures.push({ name, ordinal, reason: "invalid-server", message: "Invalid MCP server declaration" });
      continue;
    }
    const declaration = server as PortableMcpDeclaration;
    try {
      validateServer(name, declaration);
      if (declaration.type === "sse") {
        failures.push({ name, ordinal, reason: "unsupported-transport", message: "sse is not supported" });
        continue;
      }
      accepted[name] = declaration;
    } catch (error) {
      failures.push({ name, ordinal, reason: "invalid-server", message: (error as Error).message });
    }
  }
  return { accepted, failures, names };
}
const CONTROL = /[\u0000-\u001f\u007f]/u;
const SERVER_NAME = /^[^\u0000-\u001f\u007f]{1,128}$/u;
const BARE_COMMAND = /^[A-Za-z][A-Za-z0-9._-]*$/u;
const HTTP_AUTHORITY = /^https?:\/\/([^/?#\\]+)/iu;
const NON_HTTP_HEADER_BYTE = /[\u0100-\uffff]/u;

function validatePortableHttpUrl(rawUrl: string, url: URL, label: string): void {
  const authority = HTTP_AUTHORITY.exec(rawUrl)?.[1];
  const invalid = () => new Error(`${label}.url must be an absolute HTTPS or loopback HTTP URL without user information or a fragment`);
  if (!authority || authority.includes("@") || /[\\#\s]/u.test(rawUrl)) throw invalid();
  if (url.protocol === "https:") return;
  // Use the supplied host to distinguish IP literals from parser-normalized aliases.
  const host = authority.replace(/:\d*$/u, "").replace(/^\[|\]$/gu, "");
  if (host.toLowerCase() !== "localhost" && !(isIP(host) && isLoopbackUrlHostname(url.hostname))) throw invalid();
}

function relativePath(path: string, label: string): void {
  if (!path || path.includes("\\") || path.includes("${") || CONTROL.test(path) || path.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`${label} leaves its declared root`);
  }
}

function validateCwd(cwd: string, label: string): void {
  if (cwd === "${PLUGIN_ROOT}" || cwd === "${PLUGIN_DATA}") return;
  const prefixes = ["./", "${PLUGIN_ROOT}/", "${PLUGIN_DATA}/"];
  const prefix = prefixes.find((candidate) => cwd.startsWith(candidate));
  if (!prefix) throw new Error(`${label}.cwd must be plugin-relative or rooted in PLUGIN_ROOT or PLUGIN_DATA`);
  relativePath(cwd.slice(prefix.length), `${label}.cwd`);
}

function validateServer(name: string, server: PortableMcpDeclaration): void {
  const label = `mcpServers.${name}`;
  if (!SERVER_NAME.test(name) || name.trim() !== name) throw new Error(`${label} has an invalid server name`);
  if (server.type === "stdio") {
    if (server.command.includes("${") || CONTROL.test(server.command)
      || !(BARE_COMMAND.test(server.command) || server.command.startsWith("./"))) {
      throw new Error(`${label}.command must be one bare executable or a ./ package path without placeholders`);
    }
    if (server.command.startsWith("./")) relativePath(server.command.slice(2), `${label}.command`);
    const launcherLiterals = new Set(portableLauncherLiteralIndexes(name, server.command, server.args ?? []));
    for (const [index, arg] of (server.args ?? []).entries()) {
      if (launcherLiterals.has(index + 1)) continue;
      const prefix = ["${PLUGIN_ROOT}/", "${PLUGIN_DATA}/", "./"].find((candidate) => arg.startsWith(candidate));
      if (prefix) relativePath(arg.slice(prefix.length), `${label}.args[${index}]`);
      else if (arg.includes("${")) throw new Error(`${label}.args[${index}] has an unsupported placeholder`);
    }
    for (const [key, value] of Object.entries(server.env ?? {})) {
      if (!isSafeMcpEnvironmentName(key) || value.includes("\0")) throw new Error(`${label}.env.${key} is not allowed`);
    }
    for (const arg of server.args ?? []) if (arg.includes("\0")) throw new Error(`${label}.args contains NUL`);
    if (server.cwd !== undefined) validateCwd(server.cwd, label);
  } else {
    const url = parseBundledMcpUrl(server.url, `${label}.url`);
    const streamable = server.type === "streamable-http";
    if (streamable) validatePortableHttpUrl(server.url, url, label);
    else if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
      throw new Error(`${label}.url must be an HTTPS URL without credentials`);
    }
    const names = new Set<string>();
    for (const [key, value] of Object.entries(server.headers ?? {})) {
      const name = key.toLowerCase();
      if (key.length > MAX_NAME_LEN || !HTTP_HEADER_NAME_RE.test(key) || RESERVED_HEADERS.has(name) || CONTROL.test(value)
        || (streamable && (names.has(name) || NON_HTTP_HEADER_BYTE.test(value)))) {
        throw new Error(`${label}.headers.${key} is not allowed`);
      }
      names.add(name);
    }
  }
}

/** Validate the complete author document before projecting it. */
export function parsePortableMcp(bytes: Buffer | string): PortableMcpDocument {
  const root = readEnvelope(bytes);
  if (!root.ok) throw new Error(root.failure.message);
  const { accepted, failures } = readEntries(root.servers);
  const [failure] = failures;
  if (failure) throw new Error(failure.message);
  return { $schema: SCHEMA, mcpServers: accepted };
}

function isAllowedHttpCredentialHeader(header: string): boolean {
  return header.length <= MAX_NAME_LEN && HTTP_HEADER_NAME_RE.test(header)
    && !RESERVED_HEADERS.has(header.toLowerCase()) && !isHostMcpHttpHeader(header);
}

/** Recheck declaration rules after a retained projection has passed its receipt schema. */
export function retainedPortableHttpFailure(name: string, server: StaticBundledHttpServer): "invalid-server" | "invalid-auth" | undefined {
  try {
    validateServer(name, { type: "streamable-http", url: server.url, headers: server.headers });
  } catch {
    return "invalid-server";
  }
  if (server.auth === "api-key" ? !server.apiKeyHeader || !isAllowedHttpCredentialHeader(server.apiKeyHeader)
    : server.apiKeyHeader !== undefined) {
    return "invalid-auth";
  }
  return undefined;
}

function projectServer(name: string, server: PortableMcpServer, declaration: BundledMcpAuth[string] | undefined): StaticBundledMcpServer {
  if (declaration) {
    const extra = Object.keys(declaration).filter((key) => !["auth", "apiKeyEnv", "apiKeyHeader"].includes(key));
    if (extra.length > 0) throw new Error(`mcpAuth.${name} has unknown fields: ${extra.join(", ")}`);
    if (declaration.auth !== "api-key") throw new Error(`mcpAuth.${name}.auth is invalid`);
    if (server.type === "stdio" && (!declaration.apiKeyEnv || declaration.apiKeyHeader || !isSafeMcpEnvironmentName(declaration.apiKeyEnv))) {
      throw new Error(`mcpAuth.${name} needs one allowed apiKeyEnv`);
    }
    if (server.type === "streamable-http" && (!declaration.apiKeyHeader || declaration.apiKeyEnv
      || !isAllowedHttpCredentialHeader(declaration.apiKeyHeader))) {
      throw new Error(`mcpAuth.${name} needs one allowed apiKeyHeader`);
    }
  }
  if (server.type === "stdio") {
    return {
      transport: "stdio", command: server.command,
      ...(server.args ? { args: [...server.args] } : {}),
      ...(server.env ? { env: { ...server.env } } : {}),
      cwd: server.cwd ?? "${PLUGIN_ROOT}",
      ...(declaration ? { auth: "api-key", apiKeyEnv: declaration.apiKeyEnv } : {}),
    };
  } else {
    return {
      transport: "http", url: server.url,
      ...(server.headers ? { headers: { ...server.headers } } : {}),
      ...(declaration ? { auth: "api-key", apiKeyHeader: declaration.apiKeyHeader } : {}),
    };
  }
}

function projectEntries(servers: Record<string, unknown>, auth: BundledMcpAuth) {
  const { accepted, failures, names } = readEntries(servers);
  const projected = Object.create(null) as StaticBundledMcp;
  for (const [index, name] of names.entries()) {
    const server = accepted[name];
    if (!server) continue;
    try {
      projected[name] = projectServer(name, server, Object.hasOwn(auth, name) ? auth[name] : undefined);
    } catch (error) {
      failures.push({ name, ordinal: index + 1, reason: "invalid-auth", message: (error as Error).message });
    }
  }
  for (const name of Object.keys(auth).sort()) {
    if (!Object.hasOwn(servers, name)) {
      names.push(name);
      failures.push({ name, ordinal: names.length, reason: "invalid-auth", message: "mcpAuth names no MCP server" });
    }
  }
  return { projected, failures: failures.sort((a, b) => a.ordinal - b.ordinal), names };
}

function diagnosticSubjects(names: readonly string[]): ReadonlyMap<string, string> {
  return new Map(names.map((name, index) => [name, mcpDiagnosticSubject(name, index + 1)]));
}

/** Recover subjects from the retained declarations of receipts written before subjects were stored. */
export function readPortableMcpSubjects(bytes: Buffer | undefined): ReadonlyMap<string, string> {
  if (bytes === undefined) return new Map();
  const root = readEnvelope(bytes);
  if (!root.ok) throw new Error("Invalid retained MCP document");
  return diagnosticSubjects(Object.keys(root.servers).sort());
}

export function discoverPortableMcp(bytes: Buffer | string | undefined, auth: BundledMcpAuth,
  capturedSubjects?: ReadonlyMap<string, string>) {
  const root = bytes === undefined ? { ok: true as const, servers: {} } : readEnvelope(bytes);
  if (!root.ok) return { ok: false as const, reason: root.failure.reason };
  const { projected, failures, names } = projectEntries(root.servers, auth);
  const subjects = capturedSubjects ?? diagnosticSubjects(names);
  return {
    ok: true as const,
    projected,
    failures: failures.map(({ name, reason }) => ({ subject: requireMcpSubject(subjects, name), reason })),
    subjects,
  };
}

/** Keep paths symbolic so package descriptors have the same bytes under every install root. */
export function projectPortableMcp(parsed: PortableMcpDocument, auth: BundledMcpAuth = {}): StaticBundledMcp {
  const root = envelope(parsed);
  if (!root.ok) throw new Error(root.failure.message);
  const { projected, failures } = projectEntries(root.servers, auth);
  const [failure] = failures;
  if (failure) throw new Error(failure.message);
  return projected;
}

/** Export only portable fields; credential declarations belong to plugin.json. */
export function exportPortableMcp(projected: StaticBundledMcp): PortableMcpDocument {
  const mcpServers = Object.create(null) as Record<string, PortableMcpServer>;
  for (const [name, server] of Object.entries(projected)) {
    mcpServers[name] = server.transport === "stdio"
      ? { type: "stdio", command: server.command, ...(server.args ? { args: [...server.args] } : {}),
        ...(server.env ? { env: { ...server.env } } : {}), cwd: server.cwd }
      : { type: "streamable-http", url: server.url, ...(server.headers ? { headers: { ...server.headers } } : {}) };
  }
  return { $schema: SCHEMA, mcpServers };
}
