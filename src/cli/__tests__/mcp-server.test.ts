import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppCommandApi, AppCommandRequest, AppCommandResult } from "../../api/app-command-runner.js";
import { APP_API_DOC_TOPICS, APP_COMMANDS, type AppCommandSpec } from "../../contract/app-commands.js";
import { appApiDocsRoot } from "../app-api-docs.js";
import { cliHelp } from "../commands.js";
import { createAppMcpServer, parseMcpArgs, type AppMcpServerOptions } from "../mcp-server.js";

const ROWS: readonly AppCommandSpec[] = APP_COMMANDS;
const TYPE_OF = { string: "string", strings: "array", number: "number", boolean: "boolean" } as const;
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function connected(options: Partial<AppMcpServerOptions> = {}) {
  const run = vi.fn(async (_req: AppCommandRequest): Promise<AppCommandResult<string>> => ({ ok: true, data: { done: true } }));
  const api: AppCommandApi<string> = { run };
  const server = createAppMcpServer({ connect: async () => api, ...options });
  const client = new Client({ name: "test-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  return { client, run };
}

describe("ave mcp server", () => {
  it("lists one tool per runnable row with the row's schema and annotations, and no app-only rows", async () => {
    const { client } = await connected();
    const { tools } = await client.listTools();
    const runnable = ROWS.filter((spec) => spec.class !== "app-only");
    expect(tools.map((tool) => tool.name)).toEqual(runnable.map((spec) => spec.id.replace(/[.-]/g, "_")));
    for (const [index, spec] of runnable.entries()) {
      const tool = tools[index];
      expect(tool.name).toMatch(/^[a-zA-Z_][a-zA-Z0-9_]*$/);
      expect(tool.annotations, spec.id).toEqual({ readOnlyHint: spec.class === "read", destructiveHint: spec.class === "approval" });
      expect(tool.description?.startsWith(spec.summary), spec.id).toBe(true);
      expect(Object.keys(tool.inputSchema.properties ?? {}), spec.id).toEqual([...spec.args.map((arg) => arg.name), "claimedAgent", "claimedTitle"]);
      expect(tool.inputSchema.required ?? [], spec.id).toEqual(spec.args.filter((arg) => arg.required).map((arg) => arg.name));
      for (const arg of spec.args) {
        if (arg.type === "json") continue;
        expect(tool.inputSchema.properties?.[arg.name], `${spec.id} ${arg.name}`).toMatchObject({ type: TYPE_OF[arg.type], description: arg.summary });
      }
    }
    expect(tools.some((tool) => ROWS.find((spec) => spec.class === "app-only" && tool.name === spec.id.replace(/[.-]/g, "_")))).toBe(false);
  });

  it("lists exactly the read rows in read-only mode", async () => {
    const { client } = await connected({ readOnly: true });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(ROWS.filter((spec) => spec.class === "read").map((spec) => spec.id.replace(/[.-]/g, "_")));
  });

  it("runs a read and a write with the arguments and an mcp caller carrying the claims", async () => {
    const { client, run } = await connected();
    const read = await client.callTool({ name: "conversation_list", arguments: { limit: 5 } });
    expect(read.isError).toBeFalsy();
    expect(read.content).toEqual([{ type: "text", text: JSON.stringify({ done: true }, null, 2) }]);
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ command: "conversation.list", args: { limit: 5 }, caller: { via: "mcp" } }));

    await client.callTool({
      name: "conversation_rename",
      arguments: { id: "c-1", title: "Release notes", claimedAgent: "example-agent", claimedTitle: "Tidy titles" },
    });
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({
      command: "conversation.rename",
      args: { id: "c-1", title: "Release notes" },
      caller: { via: "mcp", claimedAgent: "example-agent", claimedTitle: "Tidy titles" },
    }));
  });

  it("returns a refusal as an error with the CLI's text and the same code", async () => {
    const { client, run } = await connected();
    run.mockResolvedValueOnce({ ok: false, error: "external-mutation-denied" });
    const result = await client.callTool({ name: "conversation_delete", arguments: { ids: ["c-1"] } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "conversation delete: not approved in Ave" },
      { type: "text", text: JSON.stringify({ ok: false, error: "external-mutation-denied" }) },
    ]);
  });

  it("starts and lists without Ave, and says Ave is not reachable when a tool runs", async () => {
    const { client } = await connected({ connect: async () => null });
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    const result = await client.callTool({ name: "conversation_list", arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0].text).toMatch(/^Ave is not reachable\. Is it running with Settings › Remote surfaces › Local API server on\?$/);
  });

  it("serves the guide and each skill doc as resources, byte for byte", async () => {
    const { client } = await connected();
    const root = appApiDocsRoot();
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri)).toEqual(["ave://guide", ...APP_API_DOC_TOPICS.map((topic) => `ave://skills/${topic.name}`)]);
    const guide = await client.readResource({ uri: "ave://guide" });
    expect(guide.contents).toEqual([{ uri: "ave://guide", mimeType: "text/markdown", text: readFileSync(join(root, "guide.md"), "utf8") }]);
    const skill = await client.readResource({ uri: "ave://skills/conversation" });
    expect((skill.contents[0] as { text: string }).text).toBe(readFileSync(join(root, "skills", "conversation.md"), "utf8"));
  });
});

describe("ave mcp arguments", () => {
  it("serves, serves read-only, or refuses an unknown flag with exit 2", () => {
    expect(parseMcpArgs([])).toEqual({ kind: "serve", readOnly: false });
    expect(parseMcpArgs(["--read-only"])).toEqual({ kind: "serve", readOnly: true });
    const unknown = parseMcpArgs(["--write"]);
    expect(unknown).toMatchObject({ kind: "output", output: { exitCode: 2, stdout: "" } });
    expect(unknown.kind === "output" ? unknown.output.stderr : "").toContain("unknown option: --write");
    expect(parseMcpArgs(["extra"])).toMatchObject({ kind: "output", output: { exitCode: 2 } });
  });

  it("is listed in ave --help", () => {
    expect(cliHelp("ave")).toContain("ave mcp [--read-only]");
  });
});
