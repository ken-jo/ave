import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { discoverPortableMcp } from "../../../mcp/portable-mcp.js";
import { parseAgentPluginManifest } from "../../../plugins/agent-plugin-manifest.js";
import type { AgentPluginComponents } from "../../catalog/types.js";
import { captureLocalCandidate, openLocalFolder } from "../local-content-capture.js";

/** Requirements of the Agent Plugins 1.0.0 specification; section numbers refer to that document. */
const MANIFEST_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const ROOT = { $schema: MANIFEST_SCHEMA, name: "sample-plugin" };
const SKILL = "---\nname: draft\ndescription: Write a draft\n---\nWrite a draft.\n";
const SERVER = { type: "stdio", command: "./server/run" };
const mcpDocument = (mcpServers: Record<string, unknown>) => JSON.stringify({ $schema: MCP_SCHEMA, mcpServers });

withSourceHostResources();

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "agent-plugins-conformance-"))); });
afterEach(() => rm(root, { recursive: true, force: true }));

async function write(path: string, text: string): Promise<void> {
  const target = join(root, "package", path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
}

async function load() {
  const capture = await captureLocalCandidate(await openLocalFolder(join(root, "package")), "plugins");
  if (capture?.kind !== "plugin") throw new Error("Expected a plugin capture");
  const { skills, mcpServers } = capture.record.descriptor().payload.components as AgentPluginComponents;
  return { record: capture.record, skills: skills.map(({ name }) => name), servers: Object.keys(mcpServers) };
}

describe("manifest fields (sections 5.2 to 5.5)", () => {
  const parse = (fields: Record<string, unknown>) => parseAgentPluginManifest(JSON.stringify({ ...ROOT, ...fields }));

  it("reads every permitted field", () => {
    const fields = {
      version: "1.2.0", description: "Brief plugin description",
      author: { name: "Author Name", email: "author@example.com", url: "https://example.com" },
      homepage: "https://docs.example.com/plugin", repository: "https://example.com/plugin.git", license: "MIT",
      keywords: ["keyword1", "keyword2"],
    };
    expect(parse({ ...fields, extensions: { "com.example.client": { setting: true } } })).toEqual({ ...ROOT, ...fields });
  });

  it.each(["my-plugin", "acme.tools", "lint3r", "a", "a".repeat(64), "a.-b"])("accepts the name %s", (name) => {
    expect(parse({ name }).name).toBe(name);
  });

  it.each(["My-Plugin", "-start", "end-", ".start", "end.", "has--double", "too.many..dots", "under_score", "", "a".repeat(65), 7, null])(
    "refuses the name %j", (name) => { expect(() => parse({ name })).toThrow("plugin.json /name"); });

  it.each([
    ["version", 1], ["description", null], ["homepage", {}], ["repository", { url: "https://example.com" }], ["license", ["MIT"]],
    ["keywords", "one"], ["keywords", [1]], ["author", "Author Name"], ["author", { name: 1 }],
  ])("refuses %s with the value %j", (field, value) => {
    expect(() => parse({ [field]: value })).toThrow(`plugin.json /${field}`);
  });

  it("refuses an unknown author field although an unknown top-level field is ignored", () => {
    expect(() => parse({ author: { name: "Author Name", handle: "author" } })).toThrow("plugin.json handle");
    expect(parse({ handle: "author" })).toEqual(ROOT);
  });
});

describe("package discovery (sections 4.1, 6.1 and 6.2)", () => {
  it("reports component declarations in the manifest and reads only the fixed locations", async () => {
    await write("plugin.json", JSON.stringify({ ...ROOT, skills: "./server/skills", mcpServers: { inline: SERVER } }));
    await write("skills/draft/SKILL.md", SKILL);
    await write("server/skills/other/SKILL.md", SKILL.replace("name: draft", "name: other"));
    await write("server/run", "run");
    await write("mcp.json", mcpDocument({ fixed: SERVER }));
    const { record, skills, servers } = await load();
    expect({ skills, servers }).toEqual({ skills: ["draft"], servers: ["fixed"] });
    expect(record.ignoredManifestFields.map(({ subject }) => subject).sort()).toEqual(["plugin.json.mcpServers", "plugin.json.skills"]);
  });

  it("accepts a package without any component location", async () => {
    await write("plugin.json", JSON.stringify(ROOT));
    const { record, skills, servers } = await load();
    expect({ skills, servers, diagnostics: record.diagnostics }).toEqual({ skills: [], servers: [], diagnostics: [] });
  });

  it("keeps MCP servers when skills is a file", async () => {
    await write("plugin.json", JSON.stringify(ROOT));
    await write("skills", "not a directory");
    await write("server/run", "run");
    await write("mcp.json", mcpDocument({ healthy: SERVER }));
    const { record, skills, servers } = await load();
    expect({ skills, servers }).toEqual({ skills: [], servers: ["healthy"] });
    expect(record.diagnostics.map(({ subject }) => subject)).toEqual(["skills"]);
  });

  it("keeps skills when mcp.json is a directory", async () => {
    await write("plugin.json", JSON.stringify(ROOT));
    await write("skills/draft/SKILL.md", SKILL);
    await mkdir(join(root, "package", "mcp.json"));
    const { record, skills, servers } = await load();
    expect({ skills, servers }).toEqual({ skills: ["draft"], servers: [] });
    expect(record.diagnostics.map(({ subject }) => subject)).toEqual(["mcp.json"]);
  });

  it.skipIf(process.platform === "win32")("limits a component location that links outside the package to its own type", async () => {
    await write("plugin.json", JSON.stringify(ROOT));
    await write("server/run", "run");
    await write("mcp.json", mcpDocument({ healthy: SERVER }));
    await mkdir(join(root, "outside", "draft"), { recursive: true });
    await writeFile(join(root, "outside", "draft", "SKILL.md"), SKILL);
    await symlink(join(root, "outside"), join(root, "package", "skills"), "dir");
    const { record, skills, servers } = await load();
    expect({ skills, servers }).toEqual({ skills: [], servers: ["healthy"] });
    expect(record.diagnostics.map(({ subject }) => subject)).toEqual(["skills"]);
  });
});

describe("MCP server entries (sections 7.2.1 and 7.2.2)", () => {
  it.each([
    ["no type", { command: "./server/run" }],
    ["an unknown type", { type: "http", url: "https://example.test/mcp" }],
    ["a stdio entry with a remote field", { ...SERVER, url: "https://example.test/mcp" }],
    ["a remote entry with a stdio field", { type: "streamable-http", url: "https://example.test/mcp", args: [] }],
    ["no command", { type: "stdio" }],
    ["an empty command", { type: "stdio", command: "" }],
    ["a shell command string", { type: "stdio", command: "node ./server/run" }],
    ["an absolute command", { type: "stdio", command: "/usr/bin/env" }],
    ["a parent-relative command", { type: "stdio", command: "../server/run" }],
    ["a cwd without a declared root", { ...SERVER, cwd: "server" }],
    ["an absolute cwd", { ...SERVER, cwd: "/tmp" }],
    ["a cwd that only starts like a root", { ...SERVER, cwd: `\${PLUGIN_ROOT}-other` }],
    ["a cwd under an unknown placeholder", { ...SERVER, cwd: `\${HOME}/work` }],
    ["a non-string argument", { ...SERVER, args: [1] }],
    ["a non-string environment value", { ...SERVER, env: { MODE: 1 } }],
    ["a declared PLUGIN_ROOT", { ...SERVER, env: { PLUGIN_ROOT: "/tmp" } }],
  ])("skips a server with %s and keeps the next one", (_label, refused) => {
    const result = discoverPortableMcp(mcpDocument({ "a-refused": refused, "b-healthy": SERVER }), {});
    if (!result.ok) throw new Error("Expected a valid MCP document");
    expect(Object.keys(result.projected)).toEqual(["b-healthy"]);
    expect(result.failures).toEqual([{ subject: "mcp.json#a-refused", reason: "invalid-server" }]);
  });

  it.each(["./", "./server", `\${PLUGIN_ROOT}`, `\${PLUGIN_ROOT}/server`, `\${PLUGIN_DATA}`, `\${PLUGIN_DATA}/work`])("accepts the cwd %s", (cwd) => {
    expect(discoverPortableMcp(mcpDocument({ local: { ...SERVER, cwd } }), {})).toMatchObject({ ok: true, failures: [], projected: { local: { cwd } } });
  });
});
