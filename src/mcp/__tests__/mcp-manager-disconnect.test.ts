/** Permanent retirement emits disconnect events; reconnecting the same id must not disable its cards. */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { mkdtempSync } from "node:fs";

const mockConnect = vi.fn().mockResolvedValue(undefined);
const mockDisconnect = vi.fn().mockResolvedValue(undefined);
let startOnHost = false;
import { openWindowsExtensionAttempt, windowsExtensionKey } from "../../permissions/windows-extension-lifecycle.js";
const mockGetState = vi.fn().mockReturnValue({
  id: "test-server",
  status: "connected" as const,
  registeredTools: [],
});
const mockValidateServer = vi.fn(() => ({ valid: true as const }));
const mockUnregisterByMcp = vi.fn();

vi.mock("../mcp-client.js", () => ({
  McpClient: class {
    private reportExit?: (outcome: "verified") => void;
    constructor(private readonly config: McpServerConfig, ...args: unknown[]) {
      this.retire = (args[9] as { retire?: () => Promise<void> } | undefined)?.retire;
    }
    private readonly retire?: () => Promise<void>;
    async connect() {
      if (this.retire) {
        const attempt = openWindowsExtensionAttempt(windowsExtensionKey("mcp-stdio", null, this.config.id), { retire: this.retire });
        const route = startOnHost ? "host" : "mxc";
        if (startOnHost) attempt.enterHost();
        try {
          if (attempt.needsHandoff(route)) await attempt.handoff(route);
          const exit = new Promise<"verified">(resolve => { this.reportExit = resolve; });
          attempt.commitCreate({ route, create: () => {}, bindExit: () => exit });
        } finally { attempt.abandon(); }
      }
      await mockConnect();
    }
    async disconnect(waitForExit?: boolean) {
      await mockDisconnect(waitForExit);
      this.reportExit?.("verified");
    }
    getState = mockGetState;
    setPublicationTargets() {}
  },
  scrubSecrets: (s: string) => s,
}));
vi.mock("../mcp-governance.js", () => ({
  McpGovernance: class {
    validateServer = mockValidateServer;
    getApproval = () => ({ status: "approved" });
    unregisterRuntimeApproval = vi.fn();
  },
}));
vi.mock("../../tools/registry.js", async (original) => {
  const { ToolRegistry } = await original<typeof import("../../tools/registry.js")>();
  return { ToolRegistry: class extends ToolRegistry { override unregisterByMcp = mockUnregisterByMcp; } };
});

import { McpManager } from "../mcp-manager.js";
import type { McpServerConfig } from "../types.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";

// Random temporary directories prevent predictable-path link races.
const testDir = mkdtempSync(join(tmpdir(), "ave-mcp-disc-"));
const testConfigPath = join(testDir, "mcp-servers.json");

async function makeManager(onServerDisconnected: (id: string) => void) {
  const { McpGovernance } = await import("../mcp-governance.js");
  const { ToolRegistry } = await import("../../tools/registry.js");
  return new McpManager(
    new (McpGovernance as new () => InstanceType<typeof McpGovernance>)(),
    new (ToolRegistry as new () => InstanceType<typeof ToolRegistry>)(),
    unusedNetworkFetch,
    testConfigPath,
    undefined,
    onServerDisconnected,
    { getSecret: async () => null, setSecret: async () => undefined, deleteSecret: async () => undefined },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockValidateServer.mockImplementation(() => ({ valid: true as const }));
  mockGetState.mockReturnValue({ id: "test-server", status: "connected" as const, registeredTools: [] });
  await rm(testDir, { recursive: true, force: true });
  await mkdir(testDir, { recursive: true });
});

afterAll(async () => {
  await rm(testDir, { recursive: true, force: true });
});

const httpServer = (id: string): McpServerConfig => ({
  id,
  transport: "http",
  url: "https://example.com/mcp",
});

describe("teardown paths EMIT onServerDisconnected (exactly once each)", () => {
  it("killSwitch emits once with the serverId", async () => {
    const sink = vi.fn();
    const mgr = await makeManager(sink);
    await mgr.connectServer(httpServer("kill-srv"));
    await mgr.killSwitch("kill-srv");
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith("kill-srv");
  });

  it("removeConfig emits once for a present, connected server", async () => {
    await writeFile(testConfigPath, JSON.stringify({ servers: [httpServer("rm-srv")] }), "utf-8");
    const sink = vi.fn();
    const mgr = await makeManager(sink);
    await mgr.connectServer(httpServer("rm-srv"));
    await mgr.removeConfig("rm-srv");
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith("rm-srv");
  });

  it("closes a remote connection whose removal cannot be saved, and says that the removal failed", async () => {
    await writeFile(testConfigPath, JSON.stringify({ servers: [httpServer("rm-srv")] }), "utf-8");
    const sink = vi.fn();
    const mgr = await makeManager(sink);
    await mgr.connectServer(httpServer("rm-srv"));
    vi.spyOn(mgr as unknown as { commitServerMutation(): Promise<void> }, "commitServerMutation").mockRejectedValueOnce(new Error("refused"));
    await expect(mgr.removeConfig("rm-srv", undefined, { ended: true })).rejects.toThrow("refused");
    expect(sink.mock.calls).toEqual([["rm-srv"]]);
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    expect(mockUnregisterByMcp).toHaveBeenCalledWith("rm-srv");
    expect(mgr.listServers()).toEqual([]);
    expect(await mgr.getConfigs()).toMatchObject([{ id: "rm-srv" }]);
  });

  it("disconnectAll emits once per connected id", async () => {
    const sink = vi.fn();
    const mgr = await makeManager(sink);
    await mgr.connectServer(httpServer("a"));
    await mgr.connectServer(httpServer("b"));
    await mgr.disconnectAll();
    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink.mock.calls.map((c) => c[0]).sort()).toEqual(["a", "b"]);
  });
});

describe("reconnect/replace paths EMIT ZERO (MINOR-1 regression)", () => {
  it.runIf(process.platform === "win32").each([false, true])("orders forced reconnect for a trusted host incumbent (%s)", async (trustedHost) => {
    const mgr = await makeManager(vi.fn());
    const config: McpServerConfig = { id: "stdio-reconnect", transport: "stdio", command: "node", args: ["server.js"] };
    startOnHost = trustedHost;
    try {
      await mgr.connectServer(config);
    } finally {
      startOnHost = false;
    }
    const events: string[] = [];
    mockDisconnect.mockImplementationOnce(async () => { events.push("incumbent exited"); });
    mockConnect.mockImplementationOnce(async () => { events.push("replacement started"); });
    await mgr.connectServer(config, { force: true });
    expect(events).toEqual(trustedHost
      ? ["incumbent exited", "replacement started"]
      : ["replacement started", "incumbent exited"]);
    await mgr.disconnectAll();
  });

  it("setApiKey does NOT emit (disconnect immediately followed by reconnect)", async () => {
    const servers: McpServerConfig[] = [
      { id: "key-srv", transport: "http", url: "https://example.com/mcp", auth: "api-key", apiKey: "throwaway-prior-key", apiKeyEnv: "MY_KEY" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const sink = vi.fn();
    const mgr = await makeManager(sink);
    await mgr.connectServer(servers[0]);
    await mgr.setApiKey("key-srv", "sk-new");
    expect(mockDisconnect).toHaveBeenCalled();
    expect(sink).not.toHaveBeenCalled();
  });

  it("connectServer's error-reconnect path does NOT emit", async () => {
    const sink = vi.fn();
    const mgr = await makeManager(sink);
    await mgr.connectServer(httpServer("recon-srv"));
    mockGetState.mockReturnValue({ id: "recon-srv", status: "error" as const, registeredTools: [] });
    await mgr.connectServer(httpServer("recon-srv"));
    expect(mockDisconnect).toHaveBeenCalled();
    expect(sink).not.toHaveBeenCalled();
  });
});
