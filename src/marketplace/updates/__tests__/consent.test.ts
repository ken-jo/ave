import { describe, expect, it } from "vitest";
import type { PayloadFile } from "../../../plugins/contribution-approval-digest.js";
import type { AgentPluginComponents, IndexVersion } from "../../catalog/types.js";
import { payloadFile as file } from "../../__tests__/fixtures/package-files.js";
import {
  agentPluginConsent,
  agentPluginHookEvents,
  agentPluginRuns,
  catalogDelta,
  contentConsent,
  extensionRuns,
  installedExtensionRuns,
  mcpConsent,
  parseConsentFingerprint,
  pluginConsent,
  requireConsentEqual,
  stagedDelta,
  unknownConsent,
  withRuns,
  type ConsentFingerprint,
} from "../consent.js";


interface PluginShape {
  authority?: Record<string, unknown>;
  requires?: Record<string, unknown>;
  process?: boolean;
  skill?: boolean;
  server?: string;
  hookScript?: string;
  /** No bundled server or hook: their digests cover plugin.json, so any other change to it differs there. */
  bare?: boolean;
}

function pluginPayload(shape: PluginShape = {}): { document: unknown; files: PayloadFile[] } {
  const ave: Record<string, unknown> = {
    capabilities: ["notes.read"],
    requires: { minAppVersion: "0.13.0", hostProtocol: "2", capabilities: ["calendar"], ...shape.requires },
    ...(shape.bare ? {} : { mcpServers: [{ id: "notes", path: "mcp/notes.json" }], hooks: [{ id: "audit", path: "hooks/audit.json" }] }),
    ...(shape.skill ? { skills: [{ id: "helper", path: "skills/helper" }] } : {}),
    ...(shape.process ? { process: { command: ["${PLUGIN_ROOT}/bin/run"] } } : {}),
    ...shape.authority,
  };
  const document = { name: "notes", version: "1.0.0", extensions: { "ai.agent-connector.ave": ave } };
  const files = [
    file("plugin.json", JSON.stringify(document)),
    file("mcp/notes.json", JSON.stringify({ transport: "stdio", command: "node", args: ["../dist/server.js"] })),
    file("dist/server.js", shape.server ?? "console.log('server')"),
    file("hooks/audit.json", JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["node", "${PLUGIN_ROOT}/hooks/audit.js"] }] }] } })),
    file("hooks/audit.js", shape.hookScript ?? "process.exit(0)"),
    file("bin/run", "#!/bin/sh\n"),
    ...(shape.skill ? [file("skills/helper/SKILL.md", "---\nname: helper\n---\nhelp")] : []),
  ];
  return { document, files };
}

function plugin(shape: PluginShape = {}): ConsentFingerprint {
  const { document, files } = pluginPayload(shape);
  return pluginConsent(document, files);
}

function components(overrides: Partial<AgentPluginComponents> = {}): AgentPluginComponents {
  return {
    skills: [],
    mcpServers: { notes: { transport: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.js"], cwd: "${PLUGIN_ROOT}", digest: "a".repeat(64) } },
    prompts: [],
    agents: [],
    routineTemplates: [],
    hooks: [{ event: "PreToolUse", command: ["node", "${PLUGIN_ROOT}/hook.js"], timeoutMs: 5000, digest: "b".repeat(64) }],
    ...overrides,
  };
}

const AGENT_FILES = [file("plugin.json", "{\"name\":\"notes\",\"version\":\"1.0.0\"}"), file("server.js", "server"), file("hook.js", "hook")];

function agent(overrides: { minAppVersion?: string | null; hostProtocol?: string | null; components?: AgentPluginComponents; files?: PayloadFile[] } = {}): ConsentFingerprint {
  return agentPluginConsent({
    minAppVersion: overrides.minAppVersion === undefined ? "0.13.0" : overrides.minAppVersion,
    hostProtocol: overrides.hostProtocol === undefined ? null : overrides.hostProtocol,
    components: overrides.components ?? components(),
    files: overrides.files ?? AGENT_FILES,
  });
}

function changedFields(before: ConsentFingerprint, after: ConsentFingerprint): string[] {
  return stagedDelta(before, after).map((entry) => entry.field);
}

describe("consentFingerprint: one row per field, each change alone needs review", () => {
  const base = plugin();
  const pluginRows: Array<[string, ConsentFingerprint]> = [
    ["authority.capabilities", plugin({ authority: { capabilities: ["notes.read", "notes.write"] } })],
    ["authority.networkAccess", plugin({ authority: { networkAccess: { hosts: ["api.example.com"] } } })],
    ["authority.hostSecrets", plugin({ authority: { hostSecrets: { read: ["llm.apiKey"] } } })],
    ["authority.pluginAccess", plugin({ authority: { pluginAccess: { call: ["calendar"] } } })],
    ["authority.auth", plugin({ authority: { auth: { kind: "oauth" } } })],
    ["authority.requires.capabilities", plugin({ requires: { capabilities: ["calendar", "mail"] } })],
    ["authority.dependencies", plugin({ authority: { dependencies: ["calendar"] } })],
    ["authority.sandbox", plugin({ authority: { sandbox: { filesystem: "none" } } })],
    ["hostProtocol", plugin({ requires: { hostProtocol: "5" } })],
    ["entryForm", plugin({ process: true })],
    ["contributionKinds", plugin({ skill: true })],
    ["mcpServer:notes", plugin({ server: "console.log('changed')" })],
    ["hook:audit", plugin({ hookScript: "process.exit(1)" })],
  ];
  it.each(pluginRows)("plugin %s", (field, changed) => {
    expect(changedFields(base, changed)).toContain(field);
  });

  it("plugin processTree: any file of a process extension", () => {
    const before = plugin({ process: true });
    const { document, files } = pluginPayload({ process: true });
    const after = pluginConsent(document, [...files, file("assets/readme.txt", "new")]);
    expect(changedFields(before, after)).toContain("processTree");
  });

  const agentBase = agent();
  const agentRows: Array<[string, ConsentFingerprint]> = [
    ["hostProtocol", agent({ hostProtocol: "5" })],
    ["componentKinds", agent({ components: components({ prompts: [{ name: "draft", kind: "template", digest: "c".repeat(64) }] }) })],
    ["mcpServer:notes", agent({ files: [AGENT_FILES[0]!, file("server.js", "server v2"), AGENT_FILES[2]!] })],
    ["hook:0", agent({ files: [AGENT_FILES[0]!, AGENT_FILES[1]!, file("hook.js", "hook v2")] })],
    ["mcpAuth", agent({ components: components({ mcpAuth: { kind: "api-key", name: "NOTES_KEY" } as unknown as AgentPluginComponents["mcpAuth"] }) })],
  ];
  it.each(agentRows)("agent-plugin %s", (field, changed) => {
    expect(changedFields(agentBase, changed)).toContain(field);
  });

  it("mcp mcpRuntime", () => {
    const before = mcpConsent({ transport: "stdio", command: "npx", args: ["-y", "notes-mcp@1.0.0"] });
    const after = mcpConsent({ transport: "stdio", command: "npx", args: ["-y", "notes-mcp@1.1.0"] });
    expect(changedFields(before, after)).toEqual(["mcpRuntime"]);
  });

  const provider = (json: Record<string, unknown>) => contentConsent("provider", "0.13.0", [file("provider.json", JSON.stringify(json))]);
  const providerBase = provider({ providerId: "acme", baseUrl: "https://api.acme.example" });
  it.each([
    ["providerId", provider({ providerId: "acme-2", baseUrl: "https://api.acme.example" })],
    ["baseUrl", provider({ providerId: "acme", baseUrl: "https://evil.example" })],
  ] as Array<[string, ConsentFingerprint]>)("provider %s", (field, changed) => {
    expect(changedFields(providerBase, changed)).toEqual([field]);
  });

  it("messaging-connection connection", () => {
    const changed = contentConsent("messaging-connection", "0.13.0", [file("connection.json", "{\"connectionId\":\"chat\",\"endpoint\":\"x\"}")]);
    const before = contentConsent("messaging-connection", "0.13.0", [file("connection.json", "{\"connectionId\":\"chat\"}")]);
    expect(changedFields(before, changed)).toEqual(["connection"]);
  });

  it.each(["skill", "agent", "font", "language"] as const)("%s: its files are not compared", (kind) => {
    expect(changedFields(contentConsent(kind, "0.13.0", [file("SKILL.md", "a")]), contentConsent(kind, "0.13.0", [file("SKILL.md", "b")]))).toEqual([]);
  });

  it("a narrowing is a difference too", () => {
    const wide = plugin({ authority: { capabilities: ["notes.read", "notes.write"] } });
    expect(changedFields(wide, base)).toContain("authority.capabilities");
  });

  it("the same bytes are equal, and only plugin.json's version is normalized", () => {
    expect(changedFields(base, plugin())).toEqual([]);
    const { document, files } = pluginPayload();
    const bumped = { ...(document as Record<string, unknown>), version: "1.0.1" };
    const bumpedFiles = files.map((item) => item.path === "plugin.json" ? file("plugin.json", JSON.stringify(bumped)) : item);
    expect(changedFields(base, pluginConsent(bumped, bumpedFiles))).toEqual([]);
  });
});

describe("the minimum app version is not something a person agreed to", () => {
  const connection = [file("connection.json", "{\"connectionId\":\"chat\"}")];
  const provider = [file("provider.json", "{\"providerId\":\"acme\",\"baseUrl\":\"https://api.acme.example\"}")];
  const kinds: Array<[string, (minAppVersion: string) => ConsentFingerprint]> = [
    ["plugin", (minAppVersion) => plugin({ requires: { minAppVersion }, bare: true })],
    ["agent-plugin", (minAppVersion) => agent({ minAppVersion })],
    ["provider", (minAppVersion) => contentConsent("provider", minAppVersion, provider)],
    ["messaging-connection", (minAppVersion) => contentConsent("messaging-connection", minAppVersion, connection)],
    ...(["skill", "agent", "font", "language"] as const).map((kind): [string, (minAppVersion: string) => ConsentFingerprint] =>
      [kind, (minAppVersion) => contentConsent(kind, minAppVersion, [])]),
  ];
  const listed = (print: ConsentFingerprint, minAppVersion: string): IndexVersion => ({
    version: "1.1.0", commit: "c".repeat(40), minAppVersion, publishedAt: "2026-10-01T00:00:00Z",
    ...(print.kind === "agent-plugin" ? { components: components() } : {}),
    ...(print.kind === "plugin" ? { authority: { capabilities: ["notes.read"], requires: { minAppVersion, hostProtocol: "2", capabilities: ["calendar"] } } } : {}),
  });

  it.each(kinds)("%s: a moved minimum alone is no difference, up or down, also against a stored consent", (_kind, print) => {
    for (const [from, to] of [["0.15.0", "0.16.0"], ["0.16.0", "0.15.0"]] as const) {
      const stored = parseConsentFingerprint(JSON.parse(JSON.stringify(print(from))), "consent");
      expect(stored.fields.minAppVersion).toBe(from);
      expect(catalogDelta(stored, listed(stored, to))).toEqual([]);
      expect(stagedDelta(stored, print(to))).toEqual([]);
      expect(() => requireConsentEqual("notes", stored)(print(to))).not.toThrow();
    }
  });

  it("a new right next to it is the only difference listed", () => {
    const authority = { capabilities: ["notes.read", "notes.write"] };
    const next = plugin({ authority, requires: { minAppVersion: "0.14.0" }, bare: true });
    const before = plugin({ bare: true });
    const row = { ...listed(before, "0.14.0"), authority: { ...authority, requires: { minAppVersion: "0.14.0", hostProtocol: "2", capabilities: ["calendar"] } } };
    const catalog = catalogDelta(before, row);
    expect(catalog.map((entry) => entry.field)).toEqual(["authority.capabilities"]);
    expect(stagedDelta(before, next, catalog).map((entry) => entry.field)).toEqual(["authority.capabilities"]);
  });

  it.each([["missing", undefined], ["unreadable", "latest"]])("a minimum that is %s on one side still differs", (_name, minAppVersion) => {
    const odd = plugin({ requires: { minAppVersion }, bare: true });
    const known = plugin({ bare: true });
    expect(changedFields(odd, known)).toEqual(["minAppVersion"]);
    expect(changedFields(known, odd)).toEqual(["minAppVersion"]);
    expect(changedFields(odd, odd)).toEqual([]);
  });
});

describe("unknown fields", () => {
  it("an unknown baseline field is a difference, whatever the update says", () => {
    const before = agent({ minAppVersion: null });
    expect(before.unknown).toContain("minAppVersion");
    expect(stagedDelta(before, agent({ minAppVersion: null }))).toEqual([
      expect.objectContaining({ field: "minAppVersion", before: "unknown" }),
    ]);
    expect(stagedDelta(before, agent())).toEqual([expect.objectContaining({ field: "minAppVersion", before: "unknown", after: "0.13.0" })]);
  });

  it("a baseline that could not be computed at all differs at the catalog", () => {
    expect(catalogDelta(unknownConsent("skill"), { version: "1.1.0", commit: "c".repeat(40), minAppVersion: "0.13.0", publishedAt: "2026-10-01T00:00:00Z" })).toEqual([
      expect.objectContaining({ field: "*", before: "unknown" }),
    ]);
  });

  it("a component whose closure cannot be determined is unknown on both sides, every time", () => {
    const unpinned = (version: string) => {
      const { document, files } = pluginPayload();
      return pluginConsent(document, files.map((item) => item.path === "mcp/notes.json"
        ? file("mcp/notes.json", JSON.stringify({ transport: "stdio", command: "npx", args: ["-y", "notes-mcp"], version }))
        : item));
    };
    const before = unpinned("same");
    expect(before.unknown).toEqual(["mcpServer:notes"]);
    expect(changedFields(before, unpinned("same"))).toEqual(["mcpServer:notes"]);
  });
});

describe("checkpoint one: the catalog", () => {
  const version = (overrides: Partial<IndexVersion> = {}): IndexVersion => ({
    version: "1.1.0",
    commit: "c".repeat(40),
    minAppVersion: "0.13.0",
    publishedAt: "2026-10-01T00:00:00Z",
    ...overrides,
  });

  it("an authority field the index row carries differs without a download", () => {
    const authority = { capabilities: ["notes.read", "notes.write"], requires: { minAppVersion: "0.13.0", hostProtocol: "2", capabilities: ["calendar"] } };
    expect(catalogDelta(plugin(), version({ authority })).map((entry) => entry.field)).toEqual(["authority.capabilities"]);
  });

  it("a field the index does not carry is pending, not equal: no difference yet", () => {
    const authority = { capabilities: ["notes.read"], requires: { minAppVersion: "0.13.0", hostProtocol: "2", capabilities: ["calendar"] } };
    // Bundled components require staged bytes; the index cannot establish their consent.
    expect(catalogDelta(plugin(), version({ authority }))).toEqual([]);
  });

  it("an agent plugin component the catalog adds or removes is visible", () => {
    const listed = components({ hooks: [] });
    expect(catalogDelta(agent(), version({ components: listed })).map((entry) => entry.field)).toEqual(["componentKinds", "hook:0"]);
  });

  it("every MCP server update differs at the catalog", () => {
    expect(catalogDelta(mcpConsent({ transport: "stdio", command: "uvx", args: ["notes==1.0.0"] }), version()).map((entry) => entry.field)).toEqual(["mcpRuntime"]);
  });
});

describe("storage", () => {
  it("a stored fingerprint round-trips and anything else is refused", () => {
    const print = plugin();
    expect(parseConsentFingerprint(JSON.parse(JSON.stringify(print)), "consent")).toEqual(print);
    expect(() => parseConsentFingerprint({ ...print, extra: 1 }, "consent")).toThrow(/unknown field/u);
    expect(() => parseConsentFingerprint({ ...print, kind: "widget" }, "consent")).toThrow(/package kind/u);
  });
});

describe("what a changed server or hook ran and runs: shown, never decided on", () => {
  const D1 = "1".repeat(64), D2 = "2".repeat(64);
  const ROOT = ["$", "{PLUGIN_ROOT}"].join("");

  it("reads an agent plugin's command lines and addresses by consent field", () => {
    const runs = agentPluginRuns(components({
      mcpServers: {
        notes: { transport: "stdio", command: "node", args: [`${ROOT}/dist/server.js`], env: { NOTES_MODE: "sync" }, cwd: ROOT, digest: D1 },
        remote: { transport: "http", url: "https://mcp.example.com/notes?key=secret", digest: D2 },
        plain: { transport: "http", url: "https://mcp.example.com", digest: D2 },
      },
      hooks: [
        { event: "PreToolUse", command: ["node", "dist/hook.js"], timeoutMs: 5000, digest: D1 },
        { event: "Stop", command: [], handlerType: "http", http: { url: "https://hooks.example.com/T0KEN/stop", method: "POST" }, timeoutMs: 5000, digest: D2 },
      ],
    }));
    // A path inside the package reads without the package root, the values a declaration sets stand before the command,
    // and an address shows where it goes: the rest of it can hold a secret.
    expect(Object.fromEntries(runs)).toEqual({
      "mcpServer:notes": ["NOTES_MODE=sync node dist/server.js"],
      "mcpServer:remote": ["https://mcp.example.com/…"],
      "mcpServer:plain": ["https://mcp.example.com"],
      "hook:0": ["node dist/hook.js"],
      "hook:1": ["https://hooks.example.com/…"],
    });
    expect(JSON.stringify([...runs])).not.toMatch(/secret|T0KEN/u);
    // Uncut, for a comparison only.
    expect(agentPluginRuns(components({ mcpServers: { remote: { transport: "http", url: "https://mcp.example.com/notes?key=secret", digest: D2 } }, hooks: [] }), true).get("mcpServer:remote"))
      .toEqual(["https://mcp.example.com/notes?key=secret"]);
    expect(Object.fromEntries(agentPluginHookEvents(components(), null, undefined))).toEqual({ "hook:0": "PreToolUse" });
  });

  it("reads an extension's command lines from the files that declare them, and nothing from a file it cannot read", () => {
    const { document, files } = pluginPayload();
    expect(Object.fromEntries(extensionRuns(document, files))).toEqual({
      "mcpServer:notes": ["node ../dist/server.js"],
      "hook:audit": ["node hooks/audit.js"],
    });
    expect(Object.fromEntries(installedExtensionRuns(files) ?? [])).toEqual(Object.fromEntries(extensionRuns(document, files)));
    const damaged = files.map((item) => item.path === "mcp/notes.json" ? file("mcp/notes.json", "{") : item);
    expect([...extensionRuns(document, damaged).keys()]).toEqual(["hook:audit"]);
    expect(installedExtensionRuns(files.filter((item) => item.path !== "plugin.json"))).toBeNull();
    expect(installedExtensionRuns([file("plugin.json", "{")])).toBeNull();
  });

  it("puts each side on its row only where the consent record knows that side", () => {
    const installed = new Map([["hook:0", ["node old.js"]], ["mcpServer:notes", ["node server.js"]], ["hook:2", ["node gone.js"]]]);
    const next = new Map([["hook:0", ["node new.js"]], ["mcpServer:notes", ["node server.js"]], ["hook:1", ["node added.js"]]]);
    const delta = withRuns([
      { field: "hook:0", checkpoint: "staged", before: D1, after: D2 },
      { field: "mcpServer:notes", checkpoint: "staged", before: "unknown", after: D2 },
      { field: "hook:1", checkpoint: "staged", before: null, after: D2 },
      { field: "hook:2", checkpoint: "staged", before: D1, after: null },
      { field: "hook:9", checkpoint: "staged", before: D1, after: D2 },
      { field: "capabilities", checkpoint: "catalog", before: ["a"], after: ["a", "b"] },
    ], installed, next, new Map([["hook:0", "pre"], ["hook:9", "post"]]));
    expect(delta.map((entry) => entry.event)).toEqual(["pre", undefined, undefined, undefined, "post", undefined]);
    expect(delta.map((entry) => entry.runs)).toEqual([
      { before: ["node old.js"], after: ["node new.js"] },
      { after: ["node server.js"] },
      { after: ["node added.js"] },
      { before: ["node gone.js"] },
      undefined,
      undefined,
    ]);
    // Lines that read the same after the cut, but call another address: the row says so, and the address itself is not on it.
    const hidden = withRuns([{ field: "mcpServer:remote", checkpoint: "staged", before: D1, after: D2 }, { field: "hook:0", checkpoint: "staged", before: D1, after: D2 }],
      new Map([["mcpServer:remote", ["https://mcp.example.com/…"]], ["hook:0", ["node hook.js"]]]), new Map([["mcpServer:remote", ["https://mcp.example.com/…"]], ["hook:0", ["node hook.js"]]]), undefined,
      { installed: new Map([["mcpServer:remote", ["https://mcp.example.com/team-a"]], ["hook:0", ["node hook.js"]]]), next: new Map([["mcpServer:remote", ["https://mcp.example.com/team-b"]], ["hook:0", ["node hook.js"]]]) });
    expect(hidden.map((entry) => entry.runs)).toEqual([
      { before: ["https://mcp.example.com/…"], after: ["https://mcp.example.com/…"], hiddenChanged: true },
      { before: ["node hook.js"], after: ["node hook.js"] },
    ]);
    expect(JSON.stringify(hidden)).not.toContain("team-");
    // The digests the approval binds are the ones the delta had.
    expect(delta.map(({ before, after }) => [before, after])).toEqual([[D1, D2], ["unknown", D2], [null, D2], [D1, null], [D1, D2], [["a"], ["a", "b"]]]);
  });
});
