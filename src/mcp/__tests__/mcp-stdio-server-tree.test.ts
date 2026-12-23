import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitSacrificialHostReady, spawnSacrificialHost } from "../../__tests__/support/sacrificial-host.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { __resetWrappedMcpServersForTest } from "../../permissions/sandbox-capability.js";
import { launchGateKeepsEnvironment } from "../../main/managed-child-processes.js";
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

const HOST = `
  const [clientPath, registryPath, routePath, helpersPath, resourcesPath, resources, raw] = process.argv.slice(1);
  const { configureHostResources } = await import(resourcesPath);
  configureHostResources({ resourcePath: resources, isPackaged: false });
  const [{ McpClient }, { ToolRegistry }, { reviewedHostImage }, { buildPolicy, governanceWithPolicy, stdioApproval }] =
    await Promise.all([clientPath, registryPath, routePath, helpersPath].map((path) => import(path)));
  const config = JSON.parse(raw);
  const client = new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, config.command)])), new ToolRegistry());
  await client.connect(undefined, { hostChoice: { owner: () => true, image: reviewedHostImage(config).identity } });
  process.send({ ready: true });
  setInterval(() => undefined, 1_000);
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

  it("ends with a killed app, together with children that ignore SIGTERM and with its input still unread", async () => {
    const script = join(root, "server.cjs");
    const pidFile = join(root, "pid");
    writeFileSync(script, `
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => undefined);
      const children = ["sleep 300", "trap '' TERM HUP; sleep 300 & wait"].map((code) => spawn("/bin/sh", ["-c", code], { stdio: "inherit" }).pid);
      require("node:fs").writeFileSync(process.argv[2] + "-children", children.join(" "));
      ${SERVER}`);
    const config = { id: "tree", transport: "stdio", command: "/bin/sh", args: ["-c", '"$@"; exit $?', "launcher", node, script, pidFile], sandboxEnabled: false };
    const host = spawnSacrificialHost(HOST, [
      ...["../mcp-client.ts", "../../tools/registry.ts", "../stdio-route.ts", "./test-helpers.ts", "../../main/host-resources.ts"]
        .map((path) => new URL(path, import.meta.url).href), resolve("resources"), JSON.stringify(config),
    ]);
    onTestFinished(() => { host.kill("SIGKILL"); });
    await awaitSacrificialHostReady(host, 60_000);
    pid = Number(readFileSync(pidFile, "utf8"));
    const pids = [pid, ...readFileSync(`${pidFile}-children`, "utf8").split(" ").map(Number)];
    onTestFinished(() => { for (const left of pids.filter(processIsRunning)) process.kill(left, "SIGKILL"); });
    await delay(1_000);
    expect(pids.map(processIsRunning)).toEqual([true, true, true]);
    host.kill("SIGKILL");
    await vi.waitFor(() => expect(pids.map(processIsRunning)).toEqual([false, false, false]), { timeout: 10_000, interval: 50 });
  }, 90_000);

  it("keeps a variable that the launch gate's shell could not hand on", async () => {
    const script = join(root, "server.cjs");
    const pidFile = join(root, "pid");
    writeFileSync(script, `require("node:fs").writeFileSync(process.argv[2] + "-env", String(process.env["MY-KEY"]));${SERVER}`);
    const config = { id: "tree", transport: "stdio" as const, command: node, args: [script, pidFile], env: { "MY-KEY": "kept" }, sandboxEnabled: false };
    const client = new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, config.command)])), new ToolRegistry(), unusedNetworkFetch);
    await client.connect(undefined, { hostChoice: { owner: () => true, image: reviewedHostImage(config).identity } });
    expect(readFileSync(`${pidFile}-env`, "utf8")).toBe("kept");
    await client.disconnect(true);
  }, 30_000);
});

it("gives the launch gate only an environment that its shell hands on", () => {
  expect(launchGateKeepsEnvironment({ PATH: "/bin", _X1: "a", npm_config_y: "b" })).toBe(true);
  for (const name of ["MY-KEY", "a.b", "1X", "IFS", "DYLD_LIBRARY_PATH"]) expect(launchGateKeepsEnvironment({ PATH: "/bin", [name]: "x" })).toBe(false);
});
