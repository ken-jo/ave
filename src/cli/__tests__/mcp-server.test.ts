import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppCommandApi, AppCommandRequest, AppCommandResult } from "../../api/app-command-runner.js";
import { APP_API_DOC_TOPICS, APP_COMMANDS, type AppCommandSpec } from "../../contract/app-commands.js";
import { appApiDocsRoot } from "../app-api-docs.js";
import { cliHelp } from "../commands.js";
import { createHttpAppCommandApi } from "../http-client.js";
import { createAppMcpServer, parseMcpArgs, serveAppMcp, type AppMcpServerOptions } from "../mcp-server.js";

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

describe("ave mcp while a call waits on Ave", () => {
  it("reports progress while the call is pending, and stops once it answers", async () => {
    let answer!: (result: AppCommandResult<string>) => void;
    const { client, run } = await connected({ progressIntervalMs: 5 });
    run.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const progress: number[] = [];
    const call = client.callTool({ name: "conversation_delete", arguments: { ids: ["c-1"] } }, undefined, {
      onprogress: ({ progress: value }) => progress.push(value),
    });
    await vi.waitFor(() => expect(progress.length).toBeGreaterThanOrEqual(2));
    expect(progress).toEqual(progress.map((_, index) => index + 1));
    answer({ ok: true, data: { deleted: ["c-1"] } });
    await expect(call).resolves.toMatchObject({ content: [{ type: "text", text: JSON.stringify({ deleted: ["c-1"] }, null, 2) }] });
    const seen = progress.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(progress).toHaveLength(seen);
  });

  it("sends no progress when the client did not ask for it", async () => {
    let answer!: (result: AppCommandResult<string>) => void;
    const { client, run } = await connected({ progressIntervalMs: 5 });
    run.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const notifications: string[] = [];
    client.fallbackNotificationHandler = async (notification) => { notifications.push(notification.method); };
    const call = client.callTool({ name: "conversation_delete", arguments: { ids: ["c-1"] } });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 30));
    answer({ ok: true, data: {} });
    await call;
    expect(notifications).toEqual([]);
  });

  it("aborts the dispatch when the client cancels, and never reaches Ave's core", async () => {
    const core = vi.fn();
    const { client, run } = await connected();
    let seen: AbortSignal | undefined;
    run.mockImplementationOnce(async ({ signal }) => {
      seen = signal;
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      if (!signal?.aborted) core();
      return { ok: false, error: "client-timeout" };
    });
    const controller = new AbortController();
    const call = client.callTool({ name: "conversation_delete", arguments: { ids: ["c-1"] } }, undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    controller.abort("user stopped");
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(seen?.aborted).toBe(true));
    expect(core).not.toHaveBeenCalled();
  });

  it("closes the socket to Ave when the client cancels, and opens none when the call is already cancelled", async () => {
    const requests: IncomingMessage[] = [];
    const closed = vi.fn();
    const host = createServer((req) => {
      requests.push(req);
      req.socket.on("close", closed);
    });
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    try {
      const api = createHttpAppCommandApi({ port: (host.address() as AddressInfo).port, secret: "example-secret" });
      const { client } = await connected({ connect: async () => api });
      const controller = new AbortController();
      const call = client.callTool({ name: "conversation_delete", arguments: { ids: ["c-1"] } }, undefined, { signal: controller.signal });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      controller.abort("user stopped");
      await expect(call).rejects.toThrow();
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());

      await expect(api.run({ command: "conversation.delete", args: { ids: ["c-1"] }, origin: "cli", signal: AbortSignal.abort() }))
        .resolves.toEqual({ ok: false, error: "client-timeout" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(requests).toHaveLength(1);
    } finally {
      host.closeAllConnections();
      await new Promise((resolve) => host.close(resolve));
    }
  });
});

describe("ave mcp over stdio", () => {
  it.each([
    ["ends", (stdin: PassThrough) => stdin.end()],
    ["closes without ending", (stdin: PassThrough) => stdin.emit("close")],
  ] as const)("withdraws a waiting call when the client's input %s: the socket to Ave closes, progress stops and the server ends", async (_how, goAway) => {
    const requests: IncomingMessage[] = [];
    const closed = vi.fn();
    const host = createServer((req) => {
      requests.push(req);
      req.socket.on("close", closed);
    });
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const written: string[] = [];
    stdout.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));
    try {
      const serving = serveAppMcp({
        readOnly: false, stdin, stdout, progressIntervalMs: 5,
        readConnection: async () => ({ port: (host.address() as AddressInfo).port, secret: "example-secret" }),
      });
      const send = (message: object) => stdin.write(`${JSON.stringify(message)}\n`);
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1" } } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "conversation_delete", arguments: { ids: ["c-1"] }, _meta: { progressToken: "p" } } });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      await vi.waitFor(() => expect(written.join("")).toContain("notifications/progress"));

      goAway(stdin);
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
      await expect(serving).resolves.toBeUndefined();
      const seen = written.length;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(written).toHaveLength(seen);
    } finally {
      stdin.destroy();
      host.closeAllConnections();
      await new Promise((resolve) => host.close(resolve));
    }
  });
});

describe("ave mcp finding Ave", () => {
  it("follows Ave to its new port and secret when Ave restarts between calls", async () => {
    const seen: string[] = [];
    const answering = (name: string) => createServer((req, res) => {
      seen.push(`${name} ${req.headers.authorization}`);
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, data: [] })));
    });
    const first = answering("first");
    const second = answering("second");
    await Promise.all([first, second].map((host) => new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve))));
    const portOf = (host: typeof first) => (host.address() as AddressInfo).port;
    let conn = { port: portOf(first), secret: "example-secret-1" };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = "";
    stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    try {
      const serving = serveAppMcp({ readOnly: true, stdin, stdout, readConnection: async () => conn });
      const send = (message: object) => stdin.write(`${JSON.stringify(message)}\n`);
      const answered = (id: number) => vi.waitFor(() => expect(output).toContain(`"id":${id}`));
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1" } } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "conversation_list", arguments: {} } });
      await answered(2);
      conn = { port: portOf(second), secret: "example-secret-2" };
      send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "conversation_list", arguments: {} } });
      await answered(3);
      expect(seen).toEqual(["first Bearer example-secret-1", "second Bearer example-secret-2"]);
      stdin.end();
      await serving;
    } finally {
      stdin.destroy();
      for (const host of [first, second]) {
        host.closeAllConnections();
        await new Promise((resolve) => host.close(resolve));
      }
    }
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
