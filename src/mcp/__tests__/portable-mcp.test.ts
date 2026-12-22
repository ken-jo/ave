import { describe, expect, it } from "vitest";
import { discoverPortableMcp, exportPortableMcp, parsePortableMcp, projectPortableMcp } from "../portable-mcp.js";

const SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";

function document(mcpServers: Record<string, unknown>) {
  return JSON.stringify({ $schema: SCHEMA, mcpServers });
}

describe("portable MCP configuration", () => {
  it("parses the portable variants and projects symbolic runtime fields", () => {
    const parsed = parsePortableMcp(document({
      local: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.js"], cwd: "${PLUGIN_DATA}/work", env: { DATA_FILE: "${PLUGIN_DATA}/state" } },
      remote: { type: "streamable-http", url: "https://example.test/mcp", headers: { "X-Client": "sample" } },
    }));
    expect(projectPortableMcp(parsed)).toEqual({
      local: { transport: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.js"], cwd: "${PLUGIN_DATA}/work", env: { DATA_FILE: "${PLUGIN_DATA}/state" } },
      remote: { transport: "http", url: "https://example.test/mcp", headers: { "X-Client": "sample" } },
    });
  });

  it("keeps package paths and defaults symbolic for identical authority under different roots", () => {
    const parsed = parsePortableMcp(document({ local: { type: "stdio", command: "./server/run" } }));
    const projected = projectPortableMcp(parsed, { local: { auth: "api-key", apiKeyEnv: "SERVICE_TOKEN" } });
    expect(projected.local).toEqual({ transport: "stdio", command: "./server/run", cwd: "${PLUGIN_ROOT}", auth: "api-key", apiKeyEnv: "SERVICE_TOKEN" });
    expect(projectPortableMcp(parsePortableMcp(JSON.stringify(exportPortableMcp(projected))), { local: { auth: "api-key", apiKeyEnv: "SERVICE_TOKEN" } })).toEqual(projected);
    expect(JSON.stringify(exportPortableMcp(projected))).not.toContain("SERVICE_TOKEN");
  });

  it.each([
    ["npx", ["-y", "example-server@1.2.3", "--data", "${PLUGIN_DATA}/db"]],
    ["npx", ["-y", "@example/server@1.2.3"]],
    ["uvx", ["example-server==1.2.3"]],
    ["uvx", ["--from", "example-server==1.2.3", "example-cli"]],
    ["uvx", ["--from=example-server==1.2.3", "example-cli"]],
    ["docker", ["run", "-i", "--rm", "ghcr.io/example/server:1.2.3"]],
    ["docker", ["run", "-i", "--rm", `example/server@sha256:${"a".repeat(64)}`]],
    ["node", ["${PLUGIN_ROOT}/server.js"]],
    ["bun", ["./server.ts"]],
  ])("accepts pinned portable launcher %s %j", (command, args) => {
    expect(parsePortableMcp(document({ local: { type: "stdio", command, args } })).mcpServers.local).toMatchObject({ command, args });
  });

  it.each([
    ["npx", ["example-server"]],
    ["npx", ["--registry", "https://example.test", "example-server@1.2.3"]],
    ["uvx", ["example-server"]],
    ["docker", ["run", "example/server:latest"]],
    ["docker", ["run", "--privileged", "example/server:1.2.3"]],
    ["node", ["../escape.js"]],
    ["node", ["./../escape.js"]],
    ["node", ["/usr/lib/anything.js"]],
    ["python", ["./server.py"]],
  ])("refuses unpinned or unsupported launcher %s %j", (command, args) => {
    expect(() => parsePortableMcp(document({ local: { type: "stdio", command, args } }))).toThrow();
  });

  it.each([
    ["legacy transport", { type: "sse", url: "https://example.test/mcp" }],
    ["placeholder command", { type: "stdio", command: "${PLUGIN_ROOT}/server" }],
    ["escaping command", { type: "stdio", command: "./../server" }],
    ["outside cwd", { type: "stdio", command: "node", args: ["./server/run"], cwd: "../outside" }],
    ["escaping cwd", { type: "stdio", command: "node", args: ["./server/run"], cwd: "${PLUGIN_DATA}/../outside" }],
    ["reserved environment", { type: "stdio", command: "node", args: ["./server/run"], env: { PLUGIN_DATA: "outside" } }],
    ["launcher environment", { type: "stdio", command: "node", args: ["./server/run"], env: { NPM_CONFIG_REGISTRY: "https://example.test" } }],
    ["host route", { type: "stdio", command: "node", sandboxEnabled: false }],
    ["required route", { type: "streamable-http", url: "https://example.test", sandboxEnabled: true }],
    ["unknown field", { type: "stdio", command: "node", extra: true }],
    ["unsecured URL", { type: "streamable-http", url: "http://example.test/mcp" }],
  ])("refuses %s", (_label, server) => {
    expect(() => parsePortableMcp(document({ local: server }))).toThrow();
  });

  it("names the unsupported transport", () => {
    expect(() => parsePortableMcp(document({ local: { type: "sse", url: "https://example.test/mcp" } }))).toThrow(/sse is not supported/u);
  });

  it("refuses undeclared and invalid credential declarations", () => {
    const parsed = parsePortableMcp(document({ local: { type: "stdio", command: "node", args: ["./server/run"] } }));
    expect(() => projectPortableMcp(parsed, { absent: { auth: "api-key", apiKeyEnv: "SERVICE_TOKEN" } })).toThrow(/names no MCP server/u);
    expect(() => projectPortableMcp(parsed, { local: { auth: "api-key", apiKeyHeader: "X-Token" } })).toThrow(/apiKeyEnv/u);
    expect(() => projectPortableMcp(parsed, { local: { auth: "api-key", apiKeyEnv: "NODE_OPTIONS" } })).toThrow(/apiKeyEnv/u);
    expect(() => projectPortableMcp(parsed, { local: { auth: "api-key", apiKeyEnv: "SERVICE_TOKEN", extra: true } as never })).toThrow(/unknown fields/u);
  });

  it("refuses duplicate JSON keys before projection", () => {
    expect(() => parsePortableMcp(`{"$schema":"${SCHEMA}","mcpServers":{},"mcpServers":{}}`)).toThrow();
  });

  it("keeps server names that overlap object prototype members", () => {
    const parsed = parsePortableMcp(`{"$schema":"${SCHEMA}","mcpServers":{"__proto__":{"type":"stdio","command":"./server/run"},"constructor":{"type":"stdio","command":"./server/run"},"toString":{"type":"stdio","command":"./server/run"}}}`);
    const projected = projectPortableMcp(parsed);
    expect(Object.getPrototypeOf(projected)).toBeNull();
    expect(Object.keys(projected)).toEqual(["__proto__", "constructor", "toString"]);
    expect(Object.keys(exportPortableMcp(projected).mcpServers)).toEqual(["__proto__", "constructor", "toString"]);
  });

  it("does not read inherited credential declarations", () => {
    const parsed = parsePortableMcp(document({ toString: { type: "stdio", command: "node", args: ["./server/run"] } }));
    expect(projectPortableMcp(parsed).toString).toEqual({ transport: "stdio", command: "node", args: ["./server/run"], cwd: "${PLUGIN_ROOT}" });
  });

  it("refuses control characters in HTTP header values", () => {
    expect(() => parsePortableMcp(document({ remote: { type: "streamable-http", url: "https://example.test/mcp", headers: { "X-Client": "line\r\nbreak" } } }))).toThrow(/headers/u);
  });

  it.each([
    `https://example.test/mcp?q=%23&root=\${PLUGIN_ROOT}`,
    "http://localhost:4040/mcp",
    "http://127.0.0.1/mcp",
    "http://127.12.0.1/mcp",
    "http://[::1]/mcp",
  ])("projects a valid HTTP endpoint verbatim (%s)", (url) => {
    const headers = { "X-Client": `\${PLUGIN_ROOT} \${PLUGIN_DATA} \${OTHER}` };
    const parsed = parsePortableMcp(document({ remote: { type: "streamable-http", url, headers } }));
    expect(projectPortableMcp(parsed).remote).toEqual({ transport: "http", url, headers });
  });

  it.each([
    "http://example.test/mcp",
    "http://sub.localhost/mcp",
    "http://localhost./mcp",
    "http://127.1/mcp",
    "https:example.test/mcp",
    "https:///example.test/mcp",
    "https://example.test/mcp#",
    "https://example.test/mcp#fragment",
    "https://user:password@example.test/mcp",
    "https://@example.test/mcp",
    "https://:@example.test/mcp",
  ])("refuses an invalid portable HTTP endpoint (%s)", (url) => {
    const bytes = document({ remote: { type: "streamable-http", url } });
    expect(() => parsePortableMcp(bytes)).toThrow(/\.url/u);
    expect(discoverPortableMcp(bytes, {})).toMatchObject({
      ok: true, projected: {}, failures: [{ subject: "mcp.json#remote", reason: "invalid-server" }],
    });
  });

  it.each([
    { "Bad Name": "value" },
    { "X-Client": "bad\u007fvalue" },
    { "X-Client": "bad\u0100value" },
    { "X-Client": "one", "x-client": "two" },
    { Cookie: "value" },
  ])("refuses invalid or protected portable headers (%j)", (headers) => {
    const bytes = document({ remote: { type: "streamable-http", url: "https://example.test/mcp", headers } });
    expect(() => parsePortableMcp(bytes)).toThrow();
  });

  it.each(["Accept", "Content-Type", "Mcp-Session-Id", "Mcp-Param-Tenant"])("reserves %s for the HTTP transport instead of a credential binding", (apiKeyHeader) => {
    const parsed = parsePortableMcp(document({ remote: { type: "streamable-http", url: "https://example.test/mcp" } }));
    expect(() => projectPortableMcp(parsed, { remote: { auth: "api-key", apiKeyHeader } })).toThrow(/apiKeyHeader/u);
  });
});

describe("portable MCP consumer discovery", () => {
  it.each([
    ["{", "invalid-document"],
    ["[]", "invalid-document"],
    [JSON.stringify({ $schema: SCHEMA }), "invalid-document"],
    [JSON.stringify({ $schema: SCHEMA, mcpServers: {}, extra: true }), "invalid-document"],
    [JSON.stringify({ $schema: SCHEMA, mcpServers: 42 }), "invalid-document"],
    [`{"$schema":"${SCHEMA}","mcpServers":{"a":{"type":"stdio","type":"sse"}}}`, "invalid-document"],
    [document({}).replace("1.0.0", "1.1.0"), "version-mismatch"],
    [document({}).replace("1.0.0", "9.0.0"), "unsupported-version"],
    [document(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [i, null]))), "server-limit"],
  ])("isolates a refused envelope (%#)", (bytes, reason) => {
    expect(discoverPortableMcp(bytes, {})).toEqual({ ok: false, reason });
    expect(() => parsePortableMcp(bytes)).toThrow();
  });

  it("reports only bad entries and preserves prototype-like own keys", () => {
    const bytes = document({
      "a-bad": ["secret-probe"],
      "b-sse": { type: "sse", url: "https://example.test/events" },
      "c-auth": { type: "stdio", command: "./server/run" },
      "d-bad-sse": { type: "sse", url: "not a URL" },
      "e-bad-sse": { type: "sse", url: "https://example.test/events", headers: { "X-Client": "line\nbreak" } },
      constructor: { type: "stdio", command: "./server/run" },
      "z-good": { type: "streamable-http", url: "https://example.test/mcp" },
    });
    const result = discoverPortableMcp(bytes, {
      "c-auth": { auth: "api-key", apiKeyHeader: "X-Secret" },
      orphan: { auth: "api-key", apiKeyHeader: "X-Secret" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected a valid envelope");
    expect(Object.keys(result.projected)).toEqual(["constructor", "z-good"]);
    expect(result.projected.constructor).toEqual({ transport: "stdio", command: "./server/run", cwd: `\${PLUGIN_ROOT}` });
    expect(result.failures.map(({ subject, reason }) => [subject, reason])).toEqual([
      ["mcp.json#a-bad", "invalid-server"], ["mcp.json#b-sse", "unsupported-transport"], ["mcp.json#c-auth", "invalid-auth"],
      ["mcp.json#d-bad-sse", "invalid-server"], ["mcp.json#e-bad-sse", "invalid-server"], ["mcp.json#orphan", "invalid-auth"],
    ]);
    expect(JSON.stringify(result.failures)).not.toMatch(/secret-probe|X-Secret/u);
    expect(() => parsePortableMcp(bytes)).toThrow();
  });

  it.each([undefined, document({})])("treats absent and empty documents as clean", bytes => {
    expect(discoverPortableMcp(bytes, {})).toMatchObject({ ok: true, projected: {}, failures: [] });
  });
});
