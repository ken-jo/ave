import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import type { RunnableHook } from "../../hooks/script-hook-runner.js";
import type { ScriptHookStdin } from "../../hooks/script-hook-types.js";
import { runOneHookScript } from "../../hooks/script-hook-runner.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { userServerFingerprint } from "../../mcp/user-server-trust.js";
import { ToolRegistry } from "../../tools/registry.js";

const observed = vi.hoisted(() => ({ events: [] as string[], next: 0, fail: false }));

vi.mock("node:child_process", async importActual => {
  const actual = await importActual<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...parameters: Parameters<typeof actual.spawn>) => {
      const argv = parameters[1];
      const scenario = Array.isArray(argv) ? argv[0] : undefined;
      if (scenario !== "parity-mcp" && scenario !== "parity-hook") return actual.spawn(...parameters);
      const number = ++observed.next;
      observed.events.push(`create legacy ${scenario} ${number}`);
      const child = Object.assign(new EventEmitter(), {
        pid: 30000 + number,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null as number | null, signalCode: null,
        kill() { close(0); return true; },
      });
      function close(code: number) {
        if (child.exitCode !== null) return;
        child.exitCode = code;
        observed.events.push(`close ${scenario} ${number}`);
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", code, null);
        child.emit("close", code, null);
      }
      if (observed.fail) queueMicrotask(() => close(1));
      else if (scenario === "parity-hook") child.stdin.on("end", () => {
        child.stdout.write('{"action":"allow","reason":"fixture"}');
        close(0);
      }).resume();
      else {
        let pending = "";
        child.stdin.on("data", (data: Buffer) => {
          pending += data.toString("utf8");
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            const request = JSON.parse(line) as { method: string; id?: number };
            if (request.id === undefined) continue;
            const reply = request.method === "initialize"
              ? { result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "parity", version: "1" } } }
              : request.method === "tools/list"
                ? { result: { tools: [{ name: `tool_${number}`, inputSchema: { type: "object" } }] } }
                : { error: { code: -32601, message: "Method not found" } };
            child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply })}\n`);
          }
        });
      }
      return child;
    },
  };
});

function errorIdentity(error: unknown) {
  if (!(error instanceof Error)) throw error;
  return { name: error.name, code: "code" in error ? error.code : null };
}

const payload: ScriptHookStdin = {
  hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: {},
  sessionId: "parity", trustOrigin: "user-keyboard",
};

describe.runIf(process.platform === "win32")("ordinary Windows trace at b06e62407", () => {
  beforeEach(() => { observed.events.length = 0; observed.next = 0; observed.fail = false; });

  it.each(["user-stdio-reconnect", "user-stdio-start-failure"])("%s", async scenario => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const config = { id: "parity", transport: "stdio" as const, command: process.execPath, args: ["parity-mcp"] };
    const registry = new ToolRegistry();
    const manager = new McpManager(new McpGovernance(join(root, "policy.json")), registry,
      unusedNetworkFetch, join(root, "servers.json"), undefined, undefined,
      { getSecret: async () => userServerFingerprint(config), setSecret: async () => {}, deleteSecret: async () => {} });
    const publish = () => observed.events.push(`published ${registry.listAll().map(tool => tool.name).sort().join(",")}`);
    let error: ReturnType<typeof errorIdentity> | undefined;
    try {
      observed.fail = scenario === "user-stdio-start-failure";
      try {
        await manager.connectServer({ ...config, args: [...config.args] });
        publish();
        await manager.connectServer({ ...config, args: [...config.args] }, { force: true });
      } catch (cause) { error = errorIdentity(cause); }
      publish();
    } finally {
      await manager.disconnectAll();
      await cleanupTmpDir(root);
    }
    expect({ route: "legacy", creates: observed.next, events: observed.events, error }).toMatchSnapshot();
  });

  it.each(["user-command-hook", "plugin-command-hook"])("%s", async scenario => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const hook: RunnableHook = {
      id: scenario, hookType: "pre", command: [process.execPath, "parity-hook"],
      configDir: root, hookPath: process.execPath, source: "config",
      ...(scenario === "plugin-command-hook" ? { pluginOwner: {
        pluginId: "parity", pluginVersion: "1", activationId: "first", generationId: "generation",
        localId: "pre", fingerprint: "fixture",
      }} : {}),
    };
    try {
      const { decision, reason } = await runOneHookScript(hook, payload, { cwd: root });
      expect({ route: "legacy", creates: observed.next, events: observed.events, decision, reason }).toMatchSnapshot();
    } finally {
      await cleanupTmpDir(root);
    }
  });
});
