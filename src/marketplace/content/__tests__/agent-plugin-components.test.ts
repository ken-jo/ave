import { describe, expect, it } from "vitest";
import { deriveAgentPluginComponents, discoverAgentPluginComponents, parseAgentPluginRoutineTemplates, type AgentPluginFile } from "../agent-plugin-components.js";
import { parseContent } from "../kinds.js";

const data = (path: string, text: string): AgentPluginFile => ({ path, data: Buffer.from(text) });
const packageFiles = (): AgentPluginFile[] => [
  data("plugin.json", JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "writer-plugin", version: "1.0.0", description: "Writes drafts" })),
  data("skills/draft/SKILL.md", "---\nname: draft\ndescription: Write a draft\n---\nWrite a draft.\n"),
  data("skills/draft/scripts/run.sh", "#!/bin/sh\nprintf draft\n"),
  data("ai.agent-connector.ave/prompts/draft.md", "---\nname: draft\ndescription: Write a draft\nkind: template\n---\nDraft {args}\n"),
  data("ai.agent-connector.ave/agents/review/AGENTS.md", "---\nname: review\ndescription: Review drafts\n---\nReview the draft.\n"),
  data("ai.agent-connector.ave/routines.json", JSON.stringify({ version: 1, templates: [{ id: "daily", title: "Daily draft", description: "Write a draft", trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", prePrompt: "Write a draft" }] })),
  data("mcp.json", JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { editor: { type: "stdio", command: "./server/editor", args: ["${PLUGIN_ROOT}/server/config.json"] } } })),
  data("server/editor", "#!/bin/sh\n"),
  data("server/config.json", "{}"),
];

describe("agent-plugin component authority", () => {
  const withHook = (handler: Record<string, unknown>, event = "PreToolUse") => [
    ...packageFiles(),
    data("server/hook.js", "process.stdout.write('{}')"),
    data("ai.agent-connector.ave/hooks.json", JSON.stringify({ version: 1, hooks: { [event]: [{ matcher: "^read_.*$", hooks: [handler] }] } })),
  ];

  it("derives a hook digest from symbolic argv, env, timeout, and referenced code", () => {
    const files = withHook({ type: "command", command: ["node", "${PLUGIN_ROOT}/server/hook.js", "${PLUGIN_DATA}/state.json", "literal with spaces"],
      env: { STATE: "${PLUGIN_DATA}/state.json" }, timeoutMs: 1200 });
    const [hook] = deriveAgentPluginComponents(files).hooks;
    expect(hook).toMatchObject({ event: "pre", matcher: "^read_.*$", timeoutMs: 1200,
      command: ["node", "${PLUGIN_ROOT}/server/hook.js", "${PLUGIN_DATA}/state.json", "literal with spaces"],
      env: { STATE: "${PLUGIN_DATA}/state.json" } });
    const changed = deriveAgentPluginComponents(files.map((file) => file.path === "server/hook.js" ? data(file.path, "changed") : file));
    expect(changed.hooks[0]?.digest).not.toBe(hook.digest);
  });

  it("validates HTTP handler fields and binds endpoint and headers to the component digest", () => {
    const first = deriveAgentPluginComponents(withHook({ type: "http", url: "https://hooks.example.com/check", headers: { authorization: "$HOOK_TOKEN" } })).hooks[0];
    expect(first).toMatchObject({ handlerType: "http", command: [], http: { method: "POST", headers: { authorization: "$HOOK_TOKEN" } } });
    const changed = deriveAgentPluginComponents(withHook({ type: "http", url: "https://hooks.example.com/check", headers: { authorization: "$OTHER_TOKEN" } })).hooks[0];
    expect(changed.digest).not.toBe(first.digest);
    expect(() => deriveAgentPluginComponents(withHook({ type: "http", url: "https://hooks.example.com/check", command: ["node"] }))).toThrow("invalid HTTP handler field");
    expect(() => deriveAgentPluginComponents(withHook({ type: "http", url: "https://hooks.example.com/check", method: "DELETE" }))).toThrow("require POST");
  });

  it.each([
    [{ type: "command", command: "node ./server/hook.js" }, "PreToolUse", /argv command/],
    [{ type: "command", command: ["npx", "./server/hook.js"] }, "PreToolUse", /hook executable/],
    [{ type: "command", command: ["node", "${PLUGIN_ROOT}/../hook.js"] }, "PreToolUse", /contained relative path/],
    [{ type: "command", command: ["node", "./server/hook.js", "${PLUGIN_DATA}/../state"] }, "PreToolUse", /contained relative path/],
    [{ type: "command", command: ["node", "./server/hook.js", "tmp/state"] }, "PreToolUse", /undeclared path/],
    [{ type: "command", command: ["node", "./server/hook.js", "${OTHER}/state"] }, "PreToolUse", /undeclared path/],
    [{ type: "command", command: ["node", "./missing.js"] }, "PreToolUse", /missing package file/],
    [{ type: "command", command: ["node", "./server/hook.js"], env: { PATH: "override" } }, "PreToolUse", /invalid or reserved/],
    [{ type: "command", command: ["node", "./server/hook.js"] }, "UnknownEvent", /unknown event/],
  ] as const)("rejects unsafe or unmappable hook entry %#", (handler, event, reason) => {
    expect(() => deriveAgentPluginComponents(withHook(handler, event))).toThrow(reason);
  });
  it.each(["constructor", "toString", "__proto__"])("rejects inherited hook event name %s in a package", (event) => {
    expect(() => deriveAgentPluginComponents(withHook({ type: "command", command: ["node", "./server/hook.js"] }, event)))
      .toThrow(event === "__proto__" ? /key __proto__ is not allowed/ : /unknown event/);
  });
  it.each([0.5, 1.5])("rejects fractional hook timeoutMs %s before deriving components", (timeoutMs) => {
    expect(() => deriveAgentPluginComponents(withHook({ type: "command", command: ["node", "./server/hook.js"], timeoutMs })))
      .toThrow(/handler\.timeoutMs must be a positive integer/);
  });
  it("derives stable digests from bytes and refuses a descriptor mismatch", () => {
    const files = packageFiles();
    const components = deriveAgentPluginComponents(files);
    expect(deriveAgentPluginComponents([...files].reverse())).toEqual(components);
    expect(components.skills).toMatchObject([{ name: "draft", hasScripts: true }]);
    expect(components.prompts).toMatchObject([{ name: "draft", kind: "template" }]);
    expect(components.agents).toMatchObject([{ name: "review" }]);
    expect(components.routineTemplates).toMatchObject([{ id: "daily" }]);
    expect(components.mcpServers.editor).toMatchObject({ command: "./server/editor", cwd: "${PLUGIN_ROOT}" });
    const context = { name: "writer-plugin", version: "1.0.0", payload: { manifest: "plugin.json", components }, sourceOrigin: "custom" as const };
    expect(parseContent("agent-plugin", files, context)).toEqual({
      kind: "agent-plugin", components, files, mcpSubjects: { editor: "mcp.json#editor" },
    });
    expect(() => parseContent("agent-plugin", files, { ...context, payload: { ...context.payload, components: { ...components, agents: [] } } }))
      .toThrow("agent-plugin components differ from the package tree");
  });

  it("changes only the referencing server digest when a server file changes", () => {
    const files = packageFiles();
    const original = deriveAgentPluginComponents(files);
    const changed = deriveAgentPluginComponents(files.map((file) => file.path === "server/config.json" ? data(file.path, "{\"mode\":\"new\"}") : file));
    expect(changed.mcpServers.editor?.digest).not.toBe(original.mcpServers.editor?.digest);
    expect(changed.skills).toEqual(original.skills);
    expect(changed.prompts).toEqual(original.prompts);
    expect(changed.agents).toEqual(original.agents);
    expect(changed.routineTemplates).toEqual(original.routineTemplates);
  });

  it.each([
    "server/my script.mjs",
    "server/검토 도구.mjs",
    'server/notes "draft".mjs',
  ])("includes the complete referenced path %s in the MCP digest", (path) => {
    const base = packageFiles().filter((file) => file.path !== "mcp.json");
    const manifest = data("mcp.json", JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { editor: { type: "stdio", command: "node", args: [`${"${PLUGIN_ROOT}"}/${path}`] } },
    }));
    const files = [...base, manifest, data(path, "before")];
    const before = deriveAgentPluginComponents(files);
    const after = deriveAgentPluginComponents(files.map((file) => file.path === path ? data(path, "after") : file));
    expect(after.mcpServers.editor?.digest).not.toBe(before.mcpServers.editor?.digest);
    expect(after.prompts).toEqual(before.prompts);
  });

  it("holds bundled instruction bodies to the host limits", () => {
    const files = packageFiles();
    const oversizedSkill = files.map((file) => file.path === "skills/draft/SKILL.md"
      ? data(file.path, `---\nname: draft\ndescription: Write a draft\n---\n${"x".repeat(8193)}`) : file);
    expect(() => deriveAgentPluginComponents(oversizedSkill)).toThrow("invalid SKILL.md");
    const oversizedAgent = files.map((file) => file.path === "ai.agent-connector.ave/agents/review/AGENTS.md"
      ? data(file.path, `---\nname: review\ndescription: Review drafts\n---\n${"x".repeat(16385)}`) : file);
    expect(() => deriveAgentPluginComponents(oversizedAgent)).toThrow("invalid agent name or body");
  });

  it("accepts routine prefill objects and rejects schedules the add flow cannot use", () => {
    const template = { id: "daily", title: "Daily draft", description: "Write a draft", trigger: "schedule",
      schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", prePrompt: "Write\na draft",
      suggestedScope: { pluginIds: ["writer-extension"] } };
    const read = (entry: unknown) => parseAgentPluginRoutineTemplates(Buffer.from(JSON.stringify({ version: 1, templates: [entry] })));
    expect(read(template)).toMatchObject([template]);
    expect(() => read({ ...template, schedule: "0 9 * * *" })).toThrow("must be an object");
    expect(() => read({ ...template, schedule: { repeat: { kind: "daily" } } })).toThrow("needs at");
    expect(() => read({ ...template, schedule: { repeat: { kind: "cron", expression: "invalid" } } })).toThrow("invalid cron repeat");
    expect(() => read({ ...template, prePrompt: undefined })).toThrow("needs prePrompt");
    expect(() => read({ ...template, suggestedScope: { pluginIds: ["../wrong"] } })).toThrow("invalid suggestedScope");
  });
});

describe("portable skill discovery", () => {
  it("ignores locations without an exact entry and keeps a healthy sibling", () => {
    const files = [
      ...packageFiles().filter((file) => !file.path.startsWith("skills/")),
      data("skills/notes.md", "stray"),
      data("skills/a/references/guide.md", "reference"),
      data("skills/b/skill.md", "lowercase"),
      data("skills/c/references/SKILL.md", "nested"),
      data("skills/d/SKILL.md", "---\nname: [\n---\nBody"),
      data("skills/e/SKILL.md", "---\nname: e\ndescription: Notes\nmetadata: {level: 1}\n---\nBody"),
      data("skills/f/SKILL.md", "---\nname: other\ndescription: Notes\n---\nBody"),
      data("skills/g/SKILL.md", `---\nname: g\ndescription: Notes\n---\n${"a".repeat(8193)}`),
      data("skills/z-valid/SKILL.md", "---\nname: z-valid\ndescription: Notes\n---\nBody"),
      data("skills/z-valid/references/guide.md", "healthy"),
    ];
    const result = discoverAgentPluginComponents(files);
    expect(result.components.skills).toEqual(deriveAgentPluginComponents(files.filter((file) => !/^skills\/(?:[d-g]\/|notes\.md$)/u.test(file.path))).skills);
    expect(result.components.skills.map((skill) => skill.name)).toEqual(["z-valid"]);
    expect(result.diagnostics.map(({ subject, reason }) => [subject, reason])).toEqual([
      ["skills/d/SKILL.md", "invalid-skill-format"],
      ["skills/e/SKILL.md", "invalid-skill-frontmatter"],
      ["skills/f/SKILL.md", "invalid-skill-frontmatter"],
      ["skills/g/SKILL.md", "invalid-skill-body"],
      ["skills/notes.md", "stray-skill-file"],
    ]);
    expect(() => deriveAgentPluginComponents(files)).toThrow("invalid SKILL.md");
  });
});

it.each([
  ["description: Notes\nmetadata: {1: version}", "invalid-skill-frontmatter"],
  ["description: Notes\nlicense: [one]", "invalid-skill-frontmatter"],
  ["description: Notes\nallowed-tools: [read]", "invalid-skill-frontmatter"],
  [`description: Notes\ncompatibility: ${"a".repeat(501)}`, "invalid-skill-frontmatter"],
  [`description: ${"a".repeat(1025)}`, "invalid-skill-frontmatter"],
  ["description: Notes\n---malformed closer", "invalid-skill-format"],
] as const)("refuses an invalid portable header without copying YAML values (%#)", (header, reason) => {
  const files = packageFiles();
  const source = header.endsWith("closer") ? header : `${header}\n---`;
  files.push(data("skills/review/SKILL.md", `---\nname: review\n${source}\nBody`));
  const result = discoverAgentPluginComponents(files);
  expect(result.components.skills.map(({ name }) => name)).toEqual(["draft"]);
  expect(result.diagnostics).toEqual([{
    packageName: "writer-plugin", subject: "skills/review/SKILL.md", stage: "discovery", severity: "warning", reason,
  }]);
});

it("leaves an optional empty skills directory quiet", () => {
  const files = packageFiles().filter((file) => !file.path.startsWith("skills/"));
  const absent = discoverAgentPluginComponents(files);
  expect(absent.diagnostics).toEqual([]);
  expect(absent.components.skills).toEqual([]);
  expect(discoverAgentPluginComponents(files, {}, { directories: ["skills"], omissions: [] })).toEqual(absent);
});

describe("isolated MCP discovery in a package", () => {
  const schema = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
  const files = (mcp: string) => [...packageFiles().filter(({ path }) => path !== "mcp.json"), data("mcp.json", mcp)];

  it.each([
    "{", "[]", JSON.stringify({ $schema: schema, extra: true, mcpServers: {} }),
    JSON.stringify({ $schema: schema, mcpServers: 1 }),
    JSON.stringify({ $schema: schema.replace("1.0.0", "1.1.0"), mcpServers: {} }),
    JSON.stringify({ $schema: schema.replace("1.0.0", "8.0.0"), mcpServers: {} }),
    `{"$schema":"${schema}","mcpServers":{},"mcpServers":{}}`,
  ])("retains skills with an invalid MCP envelope (%#)", bytes => {
    const result = discoverAgentPluginComponents(files(bytes));
    expect(result.components.skills).toMatchObject([{ name: "draft" }]);
    expect(Object.keys(result.components.mcpServers)).toHaveLength(0);
    expect(result.diagnostics).toMatchObject([{ subject: "mcp.json", stage: "discovery" }]);
    expect(result.skipped.has("mcp.json")).toBe(false);
    expect(() => deriveAgentPluginComponents(files(bytes))).toThrow(/mcp.json/u);
  });

  it("retains unchanged server digests while reporting host admission, binding and transport refusals", () => {
    const good = { type: "stdio", command: "./server/editor", args: [`\${PLUGIN_ROOT}/server/config.json`] };
    const mixed = files(JSON.stringify({ $schema: schema, mcpServers: {
      "a-bad": [], "b-sse": { type: "sse", url: "https://example.test/mcp" },
      "c-auth": good, "d-absent-command": { type: "stdio", command: "./server/absent" },
      "e-over-limit": { type: "stdio", command: "./server/editor", args: Array.from({ length: 65 }, () => "arg") },
      constructor: good, "z-good": good,
    } }));
    const [manifestFile] = mixed;
    if (!manifestFile) throw new Error("Missing fixture manifest");
    const manifest = JSON.parse(manifestFile.data.toString("utf8"));
    manifest.extensions = { "ai.agent-connector.ave": { mcpAuth: { "c-auth": { auth: "api-key", apiKeyHeader: "X-Probe" } } } };
    mixed[0] = data("plugin.json", JSON.stringify(manifest));
    const result = discoverAgentPluginComponents(mixed);
    expect(Object.keys(result.components.mcpServers)).toEqual(["constructor", "z-good"]);
    expect(result.components.mcpServers["z-good"]?.digest).toBe(deriveAgentPluginComponents(packageFiles()).mcpServers.editor?.digest);
    expect(result.components.mcpAuth).toBeUndefined();
    expect(result.diagnostics.map(({ reason }) => reason)).toEqual([
      "invalid-server", "unsupported-transport", "invalid-auth", "package-command", "host-limit",
    ]);
    expect(JSON.stringify(result.diagnostics)).not.toContain("X-Probe");
    expect(() => deriveAgentPluginComponents(mixed)).toThrow(/mcp.json/u);
  });
});
