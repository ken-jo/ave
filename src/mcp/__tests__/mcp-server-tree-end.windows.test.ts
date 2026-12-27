/** Real process trees: as with npx, Node starts cmd.exe, cmd.exe starts the server, and the server ignores the end of its input. */
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { forceKillAndDrainManagedChildProcesses, processExists } from "../../main/managed-child-processes.js";
import { ToolRegistry } from "../../tools/registry.js";
import { McpClient } from "../mcp-client.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "./test-helpers.js";

const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
const SERVER = `
const answer = method => method === "initialize"
  ? { result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "tree", version: "1" } } }
  : method === "tools/list" ? { result: { tools: [{ name: "pid_" + process.ppid + "_" + process.pid, inputSchema: { type: "object" } }] } }
  : { error: { code: -32601, message: "Method not found" } };
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...answer(method) }) + "\\n");
});
setTimeout(() => process.exit(), 60_000);
`;
const LAUNCHER = `
require("node:child_process").spawn('"' + process.execPath + '" "' + process.argv[2] + '"', { shell: true, stdio: "inherit", windowsHide: true }).on("exit", code => process.exit(code ?? 1));
`;

describe.runIf(process.platform === "win32")("a server that ignores the end of its input", () => {
  withSourceHostResources();

  it.each(["close", "shutdown"] as const)("leaves no process behind at %s", async ending => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-tree-")));
    const server = join(root, "server.cjs");
    const launcher = join(root, "launcher.cjs");
    writeFileSync(server, SERVER);
    writeFileSync(launcher, LAUNCHER);
    const registry = new ToolRegistry();
    const client = new McpClient({ id: "tree", transport: "stdio", command: node, args: [launcher, server] },
      governanceWithPolicy(buildPolicy([stdioApproval("tree", node)])), registry, unusedNetworkFetch);
    let pids: number[] = [];
    try {
      await client.connect();
      pids = registry.listAll().flatMap(tool => /pid_(\d+)_(\d+)/u.exec(tool.name)?.slice(1).map(Number) ?? []);
      expect(pids).toHaveLength(2);
      expect(pids.every(processExists)).toBe(true);
      const closing = client.disconnect(true);
      if (ending === "shutdown") await forceKillAndDrainManagedChildProcesses("test shutdown");
      await closing;
      await vi.waitFor(() => expect(pids.filter(processExists)).toEqual([]), { timeout: 3_000 });
    } finally {
      for (const pid of pids.filter(processExists)) process.kill(pid);
      await cleanupTmpDir(root);
    }
  });
});
