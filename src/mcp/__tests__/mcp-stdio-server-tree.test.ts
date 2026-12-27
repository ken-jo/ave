import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitSacrificialHostReady, spawnSacrificialHost } from "../../__tests__/support/sacrificial-host.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { __resetWrappedMcpServersForTest } from "../../permissions/sandbox-capability.js";
import { launchGateFailure, launchGateKeepsEnvironment, spawnGatedManagedProcess } from "../../main/managed-child-processes.js";
import { t } from "../../i18n/index.js";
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

  const startFailure = async (command: string, args: string[], cwd?: string): Promise<string> => {
    const config = { id: "tree", transport: "stdio" as const, command, args, sandboxEnabled: false, ...(cwd ? { cwd } : {}) };
    const client = new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, config.command)])), new ToolRegistry(), unusedNetworkFetch);
    const error = await client.connect(undefined, { hostChoice: { owner: () => true, image: reviewedHostImage(config).identity } })
      .then(() => undefined, (reason: unknown) => reason);
    await client.disconnect(true);
    return error instanceof Error ? error.message : `no error: ${String(error)}`;
  };

  it("says why a program cannot start", async () => {
    const moved = join(root, "moved-venv");
    writeFileSync(moved, "#!/nonexistent/python\n", { mode: 0o755 });
    const message = await startFailure(moved, []);
    expect(message).toMatch(/moved-venv.*(?:bad interpreter|not found|No such file|cannot execute)/u);
    expect(message).not.toMatch(/launch-gate|\bline \d|exec:/u);
  }, 30_000);

  it("fails the start, not the app, when a server closes its input and then ends", async () => {
    const script = join(root, "server.cjs");
    // The input is closed before the answer goes out, so every later write of the client meets a closed pipe.
    writeFileSync(script, `
      const { closeSync, readSync } = require("node:fs");
      const input = Buffer.alloc(65_536);
      const { id } = JSON.parse(input.toString("utf8", 0, readSync(0, input)));
      closeSync(0);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id,
        result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "tree", version: "1.0.0" } } }) + "\\n");
      setTimeout(() => process.exit(1), 1_000);`);
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    onTestFinished(() => { process.off("uncaughtException", uncaught); });
    expect(await startFailure(node, [script])).toContain(t("be_mcpClient.processExitedUnexpectedly"));
    expect(uncaught).not.toHaveBeenCalled();
  }, 30_000);

  it("names the program, not the gate, when the working folder is missing", async () => {
    const message = await startFailure(node, ["-e", ""], join(root, "missing"));
    expect(message).toContain(`spawn ${node} ENOENT`);
    expect(message).not.toMatch(/gate|\/bin\/sh/u);
  }, 30_000);

  it("does not take a server's own later output for a failed start", async () => {
    const script = join(root, "server.cjs");
    writeFileSync(script, `process.stdin.once("data", () => {
      process.stdout.write("{}\\n", () => setTimeout(() => { process.stderr.write("launch-gate: own words\\n", () => process.exit(1)); }, 200));
    });`);
    const message = await startFailure(node, [script]);
    expect(message).toContain(t("be_mcpClient.processExitedUnexpectedly"));
    expect(message).not.toContain("own words");
  }, 30_000);

  it("hands on every name that the rule lets through", async () => {
    const env = Object.fromEntries(["release", "BASH_ENV", "ENV", "PS4", "HISTFILE", "TERM", "SHELL", "MAILCHECK", "COLUMNS", "TMPDIR", "_X1"].map((name) => [name, "17"]));
    expect(launchGateKeepsEnvironment(env)).toBe(true);
    const child = await spawnGatedManagedProcess("/usr/bin/env", [], { env, stdio: ["ignore", "pipe", "ignore"] },
      { label: "environment", onSpawn: () => undefined, assertStillValid: () => undefined });
    let output = "";
    for await (const chunk of child.stdout ?? []) output += String(chunk);
    expect(output.split("\n")).toEqual(expect.arrayContaining(Object.keys(env).map((name) => `${name}=17`)));
  }, 30_000);
});

it("gives the launch gate only an environment that its shell hands on", () => {
  expect(launchGateKeepsEnvironment({ PATH: "/bin", _X1: "a", npm_config_y: "b" })).toBe(true);
  for (const name of [
    "MY-KEY", "a.b", "1X", "DYLD_LIBRARY_PATH", "BASH", "BASH_COMMAND", "BASH_EXECUTION_STRING", "BASH_SUBSHELL", "BASH_VERSINFO", "BASH_VERSION",
    "COMP_WORDBREAKS", "HISTCMD", "IFS", "LINENO", "OPTERR", "OPTIND", "POSIXLY_CORRECT", "PPID", "PS1", "PS2", "RANDOM", "SHELLOPTS",
  ]) expect(launchGateKeepsEnvironment({ PATH: "/bin", [name]: "x" }), name).toBe(false);
});

it.each([
  ["launch-gate: line 13: /x: No such file or directory\nlaunch-gate: line 13: exec: /x: cannot execute", "/x: No such file or directory"],
  ["launch-gate: /srv/tool: /gone/python: bad interpreter: No such file or directory\n", "/srv/tool: /gone/python: bad interpreter: No such file or directory"],
  ["launch-gate: 13: exec: /srv/tool: not found\n", "/srv/tool: not found"],
  ["Traceback: launch-gate: 13: x\n", undefined],
  ["", undefined],
])("reads the reason of a failed start from %j", (stderr, reason) => {
  expect(launchGateFailure(stderr)).toBe(reason);
});
