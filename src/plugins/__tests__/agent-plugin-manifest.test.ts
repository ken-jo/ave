import { describe, expect, it, vi } from "vitest";
import { parseAgentPluginManifest, validatePluginManifestShape } from "../agent-plugin-manifest.js";
import portableSchema from "../../../schemas/agent-plugins-manifest.schema.json" with { type: "json" };
import manifestSchema from "../../../schemas/plugin-manifest.schema.json" with { type: "json" };
import { resolveAddFormats, resolveAjv } from "../config-schema.js";

const warn = vi.fn();
vi.mock("../../lib/logger.js", () => ({
  createLogger: () => ({ warn: (...args: unknown[]) => warn(...args) }),
}));

/** An extension namespace Ave does not own: another vendor's data, never Ave fields. */
const UNKNOWN_NAMESPACE = "xyz.example";

const ROOT = { $schema: portableSchema.$id, name: "writer-plugin" };
const MARKET = { ...ROOT, version: "1.0.0", description: "Writing tools" };
const namespace = (value: unknown) => ({ ...MARKET, extensions: { "ai.agent-connector.ave": value } });
const ajv = new (resolveAjv())({ strict: true, strictRequired: false, allErrors: true, allowUnionTypes: true });
resolveAddFormats()(ajv);
const valid = ajv.compile(manifestSchema);

describe("agent-plugin manifest branches", () => {
  it("accepts a portable root, an entry extension, a process extension and a component-only plugin", () => {
    expect(valid(ROOT)).toBe(true);
    expect(valid(namespace({ entry: "dist/index.js", tools: [] }))).toBe(true);
    expect(valid(namespace({ process: { command: "./bin/worker", args: [] }, tools: [] }))).toBe(true);
    expect(valid(namespace({ requires: { minAppVersion: "0.12.0" }, mcpAuth: { editor: { auth: "api-key", apiKeyEnv: "EDITOR_KEY" } } }))).toBe(true);
    expect(parseAgentPluginManifest(JSON.stringify(MARKET))).toMatchObject(MARKET);
  });

  it("admits prompt and routine declarations on an entry extension only", () => {
    const contributions = {
      prompts: [{ id: "draft", path: "prompts/draft.md" }],
      routineTemplates: [{ id: "daily", path: "routines/templates.json" }],
    };
    const extension = namespace({ entry: "dist/index.js", tools: [], ...contributions });
    expect(valid(extension)).toBe(true);
    expect(validatePluginManifestShape(JSON.stringify(extension))).toMatchObject({ document: extension, projected: extension, executable: true });
    expect(valid(namespace(contributions))).toBe(false);
    expect(valid(namespace({ entry: "dist/index.js", tools: [], prompts: [{ id: "draft", path: "prompts/draft.md", extra: true }] }))).toBe(false);
  });

  it("refuses malformed markers, mixed branches and extension authority in a component-only plugin", () => {
    for (const value of [
      { entry: null, tools: [] },
      { entry: "dist/index.js", process: { command: "./bin/worker" }, tools: [] },
      { entry: "dist/index.js" },
      { capabilities: [] },
      { mcpAuth: { editor: { auth: "api-key", apiKeyEnv: "EDITOR_KEY", extra: true } } },
      { requires: { hostProtocol: "2", minAppVersion: "0.12.0" } },
    ]) {
      expect(valid(namespace(value)), JSON.stringify(value)).toBe(false);
      expect(() => parseAgentPluginManifest(JSON.stringify(namespace(value)))).toThrow();
    }
  });

  it("requires marketplace metadata and matches the index identity", () => {
    for (const value of [{}, { ...MARKET, $schema: "wrong" }, { ...MARKET, name: "other-plugin" }, { ...MARKET, version: "2.0.0" }]) {
      expect(() => parseAgentPluginManifest(JSON.stringify(value), { name: "writer-plugin", version: "1.0.0" })).toThrow();
    }
    expect(parseAgentPluginManifest(JSON.stringify(ROOT))).toEqual(ROOT);
    expect(() => parseAgentPluginManifest(JSON.stringify({ ...MARKET, extensions: { "ai.agent-connector.ave": { entry: "dist/index.js", tools: [] } } }))).toThrow("extension process");
    expect(() => parseAgentPluginManifest(JSON.stringify(namespace({ process: { command: "./bin/plugin" }, tools: [] })))).toThrow("extension process");
  });

  it("reads an unknown extension namespace as another vendor's data, never as Ave fields", () => {
    // Only the Ave namespace is interpreted; unknown extension namespaces pass through unread.
    const entry = { entry: "dist/index.js", tools: [] };
    expect(() => parseAgentPluginManifest(JSON.stringify(namespace(entry)))).toThrow("extension process");
    const unknownOnly = JSON.stringify({ ...MARKET, extensions: { [UNKNOWN_NAMESPACE]: entry } });
    expect(validatePluginManifestShape(unknownOnly)).toMatchObject({ projected: MARKET, executable: false });
    expect(parseAgentPluginManifest(unknownOnly)).toMatchObject(MARKET);
    // A malformed Ave block beside an unknown namespace is still refused.
    const both = JSON.stringify({ ...MARKET, extensions: { "ai.agent-connector.ave": { entry: null, tools: [] }, [UNKNOWN_NAMESPACE]: { displayName: "Writer" } } });
    expect(() => validatePluginManifestShape(both)).toThrow("plugin.json /extensions/ai.agent-connector.ave/entry: must be string");
  });

  it.each(["x", "7notes", "notes.review"])("admits portable name %s without catalog metadata", (name) => {
    expect(parseAgentPluginManifest(JSON.stringify({ ...ROOT, name }))).toEqual({ ...ROOT, name });
  });

  it.each([undefined, null, "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", "https://example.test/plugin.schema.json"])(
    "refuses a missing or unsupported schema URI (%s)",
    ($schema) => expect(() => parseAgentPluginManifest(JSON.stringify({ ...ROOT, $schema }))).toThrow("plugin.json $schema"),
  );

  it("keeps portable metadata strings and preserves the raw document while projecting known fields", () => {
    const portable = { ...ROOT, version: "winter edition", description: "", homepage: "relative", repository: "repository",
      license: "", author: { email: "contact" }, keywords: [""] };
    const document = { ...portable, ignored: { process: true }, extensions: { [UNKNOWN_NAMESPACE]: false } };
    warn.mockClear();
    expect(validatePluginManifestShape(JSON.stringify(document))).toEqual({ document, projected: portable, executable: false });
    expect(warn.mock.calls).toEqual([
      ["plugin.json: ignoring unknown top-level field ignored"],
      [`plugin.json: ignoring unknown extensions namespace ${UNKNOWN_NAMESPACE}`],
    ]);
    expect(() => parseAgentPluginManifest(JSON.stringify(document), { publisher: true })).toThrow();
  });

  it.each([null, 123, [], "extensions"])("ignores and reports non-object extensions (%j)", (extensions) => {
    warn.mockClear();
    expect(parseAgentPluginManifest(JSON.stringify({ ...ROOT, extensions }))).toEqual(ROOT);
    expect(warn).toHaveBeenCalledWith("plugin.json: ignoring non-object extensions");
    expect(() => parseAgentPluginManifest(JSON.stringify({ ...ROOT, extensions }), { publisher: true })).toThrow();
  });

  it("reports each unknown extensions namespace as it reports an unknown top-level field, and never the Ave one", () => {
    warn.mockClear();
    validatePluginManifestShape(JSON.stringify({ ...MARKET, extensions: { "ai.agent-connector.ave": { displayName: "Writer" }, [UNKNOWN_NAMESPACE]: {} } }));
    expect(warn.mock.calls).toEqual([[`plugin.json: ignoring unknown extensions namespace ${UNKNOWN_NAMESPACE}`]]);
    warn.mockClear();
    validatePluginManifestShape(JSON.stringify(namespace({ displayName: "Writer" })));
    expect(warn).not.toHaveBeenCalled();
  });
});

it.each(["host:git", "host:other"])("refuses a reserved host owner as a plugin name %s", name => {
  expect(() => validatePluginManifestShape(JSON.stringify({ ...MARKET, name }))).toThrow(/plugin\.json \/name: must match pattern/);
});
