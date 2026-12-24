import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { __resetWrappedMcpServersForTest } from "../../permissions/sandbox-capability.js";
import { ToolRegistry } from "../../tools/registry.js";
import { reviewedHostImage } from "../stdio-route.js";
import { McpClient } from "../mcp-client.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "./test-helpers.js";

withSourceHostResources();

/** Plain Node: the test runner itself is Electron. */
const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;

const processIsRunning = (pid: number) => {
  try { return process.kill(pid, 0); } catch { return false; }
};

/** Answers the handshake, writes down its own process id, and stays alive after its input closes, as many servers do. */
const SERVER = `
  require("node:fs").writeFileSync(process.argv[2], String(process.pid));
  setInterval(() => undefined, 1_000);
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const answer = {
      initialize: { result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "tree", version: "1.0.0" } } },
      "tools/list": { result: { tools: [] } },
    }[method] ?? { error: { code: -32601, message: "Method not found" } };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...answer }) + "\\n");
  });
`;

describe.skipIf(process.platform === "win32")("an MCP server that a launcher such as npx or uvx started", () => {
  let root: string;
  let pid: number | undefined;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-server-tree-")));
    vi.stubEnv("AVE_HOME", join(root, "ave-home"));
    pid = undefined;
    __resetWrappedMcpServersForTest();
  });

  afterEach(() => {
    if (pid !== undefined && processIsRunning(pid)) process.kill(pid, "SIGKILL");
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([undefined, false])("ends with the connection when its container setting is %s", async (sandboxEnabled) => {
    const script = join(root, "server.cjs");
    const pidFile = join(root, "pid");
    writeFileSync(script, SERVER);
    const config = {
      id: "tree", transport: "stdio" as const, command: "/bin/sh",
      args: ["-c", '"$@"; exit $?', "launcher", node, script, pidFile],
      ...(sandboxEnabled === undefined ? {} : { sandboxEnabled }),
    };
    const client = new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, config.command)])), new ToolRegistry(), unusedNetworkFetch);
    await client.connect(undefined, sandboxEnabled === false
      ? { hostChoice: { owner: () => true, image: reviewedHostImage(config).identity } } : undefined);
    const server = Number(readFileSync(pidFile, "utf8"));
    pid = server;
    expect(processIsRunning(server)).toBe(true);
    await client.disconnect(true);
    await vi.waitFor(() => expect(processIsRunning(server)).toBe(false), { timeout: 5_000, interval: 50 });
  }, 30_000);
});
