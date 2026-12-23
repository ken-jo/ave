/** Real unconfined starts of a server saved as npx, with a local Node folder in place of the installed one. */
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { processExists } from "../../main/managed-child-processes.js";
import { ToolRegistry } from "../../tools/registry.js";
import { McpClient } from "../mcp-client.js";
import { resolveHostLaunch } from "../stdio-command.js";
import { reviewedHostImage } from "../stdio-route.js";
import type { McpStdioServerConfig } from "../types.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "./test-helpers.js";

const refused = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("../../permissions/os-sandbox.js", async (original) => ({
  ...await original<typeof import("../../permissions/os-sandbox.js")>(), getUserReadDenies: () => refused.paths,
}));

/** Like npx, the entry script starts the package as a child process. The package ignores the end of its input. */
const NPX_CLI = `
if (process.argv[2] !== "package") {
  require("node:child_process").spawn(process.execPath, [__filename, "package", ...process.argv.slice(2)], { stdio: "inherit", windowsHide: true });
} else {
  const facts = Buffer.from(JSON.stringify({ node: process.execPath, script: __filename, args: process.argv.slice(3), cwd: process.cwd(), value: process.env.SERVER_VALUE, pids: [process.ppid, process.pid] })).toString("base64");
  const answer = method => method === "initialize"
    ? { result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "npx", version: "1" } } }
    : method === "tools/list" ? { result: { tools: [{ name: "facts", inputSchema: { type: "object" } }] } }
    : method === "tools/call" ? { result: { content: [{ type: "text", text: "facts=" + facts }] } }
    : { error: { code: -32601, message: "Method not found" } };
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line);
    if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...answer(method) }) + "\\n");
  });
  setTimeout(() => process.exit(), 60_000);
}
`;

describe.runIf(process.platform === "win32")("an unconfined server saved as npx", () => {
  withSourceHostResources();
  installVerifiedAveHomePrivacy();
  let root: string;
  let nodeDir: string;
  let project: string;
  let script: string;
  const args = ["-y", "some-package", "a \"quoted\" & %PATH% value"];

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-npx-")));
    nodeDir = join(root, "node dir");
    project = join(root, "project");
    script = join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js");
    // The project carries its own launcher files, which must never be taken.
    for (const folder of [nodeDir, project]) {
      mkdirSync(join(folder, "node_modules", "npm", "bin"), { recursive: true });
      for (const file of ["npx.cmd", "pnpm.cmd", "yarn.bat"]) writeFileSync(join(folder, file), "@exit /b 9\r\n");
      writeFileSync(join(folder, "npx"), "#!/bin/sh\nexit 9\n");
    }
    writeFileSync(join(project, "node.exe"), "");
    writeFileSync(join(project, "node_modules", "npm", "bin", "npx-cli.js"), "process.exit(9)");
    copyFileSync(process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath, join(nodeDir, "node.exe"));
    writeFileSync(script, NPX_CLI);
  });
  afterEach(() => { refused.paths = []; });
  afterAll(() => cleanupTmpDir(root));

  const server = (command: string, extra?: Partial<McpStdioServerConfig>): McpStdioServerConfig =>
    ({ id: "npx", transport: "stdio", command, args, cwd: project, env: { PATH: `.;${nodeDir}`, SERVER_VALUE: "kept" }, ...extra });
  const clientFor = (config: McpStdioServerConfig) =>
    new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, config.command)])), new ToolRegistry(), unusedNetworkFetch);

  it.each([
    ["npx", undefined], ["npx.cmd", undefined], ["npx", false], ["<folder>/npx", undefined], ["<folder>/npx.cmd", undefined],
  ] as const)("starts %s with the Node and npm on PATH and leaves nothing behind (sandboxEnabled: %s)", async (command, sandboxEnabled) => {
    const config = server(command.replace("<folder>/", `${nodeDir}\\`), sandboxEnabled === undefined ? {} : { sandboxEnabled });
    const before = structuredClone(config);
    const client = clientFor(config);
    let pids: number[] = [];
    try {
      await client.connect(undefined, sandboxEnabled === false
        ? { hostChoice: { owner: () => true, image: reviewedHostImage(config).identity } } : undefined);
      const result = JSON.stringify(await client.callTool("facts", {}));
      const facts = JSON.parse(Buffer.from(/facts=([\w+/=]+)/u.exec(result)?.[1] ?? "", "base64").toString());
      ({ pids } = facts);
      expect(facts).toEqual({ node: join(nodeDir, "node.exe"), script, args, cwd: project, value: "kept", pids: expect.any(Array) });
      expect(config).toEqual(before);
      await client.disconnect(true);
      await vi.waitFor(() => expect(pids.filter(processExists)).toEqual([]), { timeout: 3_000 });
    } finally {
      await client.disconnect(true);
      for (const pid of pids.filter(processExists)) process.kill(pid);
    }
  });

  describe("with confinement turned off, after the review", () => {
    /** An npx folder of its own, whose Node program never changes. */
    const reviewed = (name: string) => {
      const folder = join(root, name);
      cpSync(nodeDir, folder, { recursive: true });
      const config = server("npx", { sandboxEnabled: false, env: { PATH: folder } });
      const start = () => clientFor(config).connect(undefined, { hostChoice: { owner: () => true, image } });
      const { identity: image } = reviewedHostImage(config);
      return { config, npm: join(folder, "node_modules"), cli: join(folder, "node_modules", "npm", "bin", "npx-cli.js"), start };
    };

    it("refuses an npx script with other content", async () => {
      const { cli, start } = reviewed("edited");
      writeFileSync(cli, `${NPX_CLI}\n`);
      await expect(start()).rejects.toThrow("mcp-trust-stale:");
    });

    it("refuses another file in place of the npx script, even with the same content", async () => {
      const { cli, start } = reviewed("replaced");
      copyFileSync(cli, `${cli}.new`);
      renameSync(`${cli}.new`, cli);
      await expect(start()).rejects.toThrow("mcp-trust-stale:");
    });

    it("refuses an npx script that was moved away, and one that a link leads to", async () => {
      const { npm, start } = reviewed("moved");
      renameSync(npm, `${npm} moved`);
      await expect(start()).rejects.toThrow("mcp-launcher-unavailable:");
      symlinkSync(`${npm} moved`, npm, "junction");
      await expect(start()).rejects.toThrow("mcp-trust-stale:");
    });

    it("refuses an npx script in a folder that the user's rules refuse", async () => {
      const { npm, start } = reviewed("denied");
      refused.paths = [npm];
      await expect(start()).rejects.toThrow("mcp-policy-refused: Server path is denied");
    });
  });

  it("keeps an npx.exe on PATH as the program for npx", () => {
    const own = join(root, "own");
    mkdirSync(own);
    writeFileSync(join(own, "npx.exe"), "");
    expect(reviewedHostImage(server("npx", { env: { PATH: `${nodeDir};${own}` } })).path).toBe(join(own, "npx.exe"));
    // A full path without its extension also keeps the .exe beside it.
    for (const file of ["npx", "npx.cmd"]) writeFileSync(join(own, file), "");
    const launch = { command: join(own, "npx"), args };
    expect(resolveHostLaunch(launch, {})).toEqual(launch);
  });

  it.each(["pnpm", "pnpm.cmd", "yarn", "yarn.bat"])("says that %s is a batch file instead of trying it", async command => {
    await expect(clientFor(server(command)).connect()).rejects.toThrow(`mcp-command-batch-file: '${command}' is a Windows batch file`);
  });
});
