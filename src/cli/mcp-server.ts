/**
 * cli/mcp-server.ts — `ave mcp`: the app command table served to an MCP client over stdio.
 *
 * The server is a client of the same loopback `/v1/dispatch` as the CLI, with the same bearer discovery; the host stamps
 * the origin and decides every call, so the server holds no authority of its own. Only `caller.via` says it was MCP.
 * Tools come from {@link appCommandTools}; the guide and the skill docs are served as resources, from the same files
 * `ave guide` and `ave skills` read.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Readable, Writable } from "node:stream";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AppCommandApi, AppCommandResult } from "../api/app-command-runner.js";
import { APP_API_DOC_TOPICS, appApiDocResourceUri, type AppCommandCaller, type AppCommandSpec } from "../contract/app-commands.js";
import { appApiDocsRoot, readAppApiDoc } from "./app-api-docs.js";
import { CLI_EXIT_OK, CLI_EXIT_USAGE, CLI_MCP_COMMAND, type CliOutput, cliRefusalText } from "./commands.js";
import { type CliConnection, createHttpAppCommandApi, readLocalApiConnection } from "./http-client.js";
import { appCommandTools } from "./mcp-tools.js";

export interface AppMcpServerOptions {
  /** Serve the read commands only. */
  readOnly?: boolean;
  /** Where the guide and skill docs are read; defaults to Ave's resources. */
  docsRoot?: string;
  /** Find the running Ave for one call; null when it is not running or its local API is off. */
  connect(): Promise<AppCommandApi<string> | null>;
  /** How often a call that waits on Ave (an approval card) reports progress, when the client asked for it. */
  progressIntervalMs?: number;
}

const PROGRESS_INTERVAL_MS = 10_000;
const CANCELLED_RESULT: AppCommandResult<string> = {
  ok: false, error: "cancelled", message: "cancelled by the client; any pending approval card was withdrawn",
};

function toolResult(spec: AppCommandSpec, result: AppCommandResult<string>): CallToolResult {
  if (result.ok) return { content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }] };
  return { isError: true, content: [{ type: "text", text: cliRefusalText(spec, result) }, { type: "text", text: JSON.stringify(result) }] };
}

function docResource(uri: URL, root: string, name?: string) {
  const read = readAppApiDoc(root, name);
  if (!read.ok) throw new Error(`The app API docs are not installed at ${root}.`);
  return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: read.text }] };
}

/** The MCP server for `ave mcp`, not yet connected to a transport. Listing tools and reading docs need no running Ave. */
export function createAppMcpServer(options: AppMcpServerOptions): McpServer {
  // The app API version, as in `/v1/dispatch`.
  const server = new McpServer({ name: "ave", version: "1" });
  for (const tool of appCommandTools({ readOnly: options.readOnly })) {
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    }, async (input, extra) => {
      const { claimedAgent, claimedTitle, ...args } = input as Record<string, unknown>;
      const caller: AppCommandCaller = { via: "mcp" };
      if (typeof claimedAgent === "string") caller.claimedAgent = claimedAgent;
      if (typeof claimedTitle === "string") caller.claimedTitle = claimedTitle;
      const { signal } = extra;
      const api = signal.aborted ? null : await options.connect();
      if (signal.aborted) return toolResult(tool.spec, CANCELLED_RESULT);
      if (api === null) return toolResult(tool.spec, { ok: false, error: "server-unavailable" });
      // A card can wait on the user for minutes: report progress so a client may keep the call alive.
      const progressToken = extra._meta?.progressToken;
      let progress = 0;
      const ticker = progressToken === undefined ? undefined : setInterval(() => {
        progress += 1;
        void extra.sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress, message: "Waiting for Ave (an approval card may be open)." },
        }).catch(() => undefined);
      }, options.progressIntervalMs ?? PROGRESS_INTERVAL_MS);
      try {
        const result = await api.run({ command: tool.spec.id, args, origin: "cli", caller, signal });
        // After a cancel the MCP spec sends no response, so this result is not delivered; what the cancel guarantees is that
        // the aborted request to Ave withdraws its card (the socket-close test). Do not report it as the CLI's own timeout.
        return toolResult(tool.spec, signal.aborted ? CANCELLED_RESULT : result);
      } finally {
        clearInterval(ticker);
      }
    });
  }
  const root = options.docsRoot ?? appApiDocsRoot();
  server.registerResource("guide", appApiDocResourceUri(), {
    title: "Ave app API guide",
    description: "How to reach Ave, the command list and the error codes. Read this first.",
    mimeType: "text/markdown",
  }, (uri) => docResource(uri, root));
  for (const topic of APP_API_DOC_TOPICS) {
    server.registerResource(`skills-${topic.name}`, appApiDocResourceUri(topic.name), {
      title: topic.title,
      description: topic.description,
      mimeType: "text/markdown",
    }, (uri) => docResource(uri, root, topic.name));
  }
  return server;
}

/** `ave mcp` arguments: serve, print help, or a usage error (exit 2). */
export function parseMcpArgs(argv: readonly string[], program = "ave"):
  | { kind: "serve"; readOnly: boolean }
  | { kind: "output"; output: CliOutput } {
  const usage = `Usage: ${program} ${CLI_MCP_COMMAND.words}\n\n${CLI_MCP_COMMAND.summary}\n`;
  if (argv.includes("--help")) return { kind: "output", output: { stdout: usage, stderr: "", exitCode: CLI_EXIT_OK } };
  const unknown = argv.find((token) => token !== "--read-only");
  if (unknown !== undefined) {
    const message = unknown.startsWith("--") ? `unknown option: ${unknown}` : `unexpected argument: ${unknown}`;
    return { kind: "output", output: { stdout: "", stderr: `error: ${message}\n\n${usage}`, exitCode: CLI_EXIT_USAGE } };
  }
  return { kind: "serve", readOnly: argv.includes("--read-only") };
}

/** One HTTP client per server, rebuilt only when Ave restarts with a new port or secret. */
function sharedLocalApi(
  read: () => Promise<CliConnection | null> = readLocalApiConnection,
): () => Promise<AppCommandApi<string> | null> {
  let shared: { key: string; api: AppCommandApi<string> } | undefined;
  return async () => {
    const conn = await read();
    if (conn === null) return null;
    const key = `${conn.port}:${conn.secret}`;
    if (shared?.key !== key) shared = { key, api: createHttpAppCommandApi(conn) };
    return shared.api;
  };
}

/** Serve over stdio until the client disconnects. */
export async function serveAppMcp(options: {
  readOnly: boolean;
  stdin?: Readable;
  stdout?: Writable;
  readConnection?: () => Promise<CliConnection | null>;
  progressIntervalMs?: number;
}): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const server = createAppMcpServer({
    readOnly: options.readOnly, connect: sharedLocalApi(options.readConnection), progressIntervalMs: options.progressIntervalMs,
  });
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => resolve();
  });
  // The stdio transport does not close when the client goes away; closing the server aborts every pending call, which
  // ends its request to Ave and withdraws any card it opened.
  const close = () => void server.close();
  stdin.once("end", close);
  stdin.once("close", close);
  await server.connect(new StdioServerTransport(stdin, options.stdout ?? process.stdout));
  await closed;
}
