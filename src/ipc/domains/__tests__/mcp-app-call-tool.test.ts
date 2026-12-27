import { collectPermissionEvents } from "../../../__tests__/support/permission-events.js";
// Tool calls must clear sender, server-ownership, visibility, and permission gates.
import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest";
import { makeAppIpcInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: vi.fn(() => "") },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
  webContents: { fromId: vi.fn() },
}));

const CHANNEL = "ave:mcp:call-tool";
const LOOPBACK_GENERATION = "generation-acme-1";
const invoke = makeAppIpcInvoker(handlers);

async function setup() {
  handlers.clear();
  vi.clearAllMocks();

  const callFromApp = vi.fn(async () => "plugin-result");
  const invokePluginTool = vi.fn(async () => "external-result");
  const requestPluginOperationGrant = vi.fn(async () => ({
    operationGrantToken: "host-one-shot-token",
    grantId: "grant-1",
    expiresAt: Date.now() + 60_000,
  }));

  const deps = {
    pluginRuntime: {
      subscribePluginStateChange: vi.fn(() => () => undefined),
      resolveToolOwner: vi.fn((method: string) =>
        method === "acme_open" || method === "acme_write" ? "acme-cards" : undefined),
      callFromApp,
      getPerfStats: vi.fn(() => ({})),
    },
    pluginLoopbackManager: {
      has: vi.fn((serverId: string) => serverId === "acme-cards"),
      assertCardGeneration: vi.fn(),
      readUiResource: vi.fn(),
    },
    mcpManager: {
      namespacedToolName: vi.fn((_serverId: string, toolName: string) =>
        toolName.startsWith("mcp_gh_") ? toolName : `mcp_gh_${toolName}`,
      ),
      readUiResource: vi.fn(),
      listServers: vi.fn(() => []),
    },
    toolRegistry: {
      size: 0,
      findByName: vi.fn((name: string) =>
        name === "mcp_gh_query"
          ? { name: "mcp_gh_query", mcpServerId: "github", appInvokable: true }
          : name === "acme_write"
            ? {
                name: "acme_write",
                pluginId: "acme-cards",
                operationPolicy: {
                  discriminant: "operation",
                  operations: {
                    update: {
                      kind: "write",
                      minimumRisk: "write",
                      appVisible: true,
                      requiresRead: {
                        tool: "acme_read",
                        operations: ["get"],
                        maxAgeMs: 60_000,
                      },
                    },
                    reserve: {
                      kind: "write",
                      minimumRisk: "write",
                      appVisible: true,
                    },
                  },
                },
              }
          : undefined,
      ),
    },
    getPluginToolInvoker: () => invokePluginTool,
    requestPluginOperationGrant,
    settingsService: { get: vi.fn(() => ({})) },
    pluginMarketplace: { list: vi.fn(async () => []) },
    getMainWindow: vi.fn(() => null),
    getAppWindows: vi.fn(() => []),
  };

  const { registerPluginsHandlers } = await import("../plugins.js");
  registerPluginsHandlers(deps as never);
  return { deps, callFromApp, invokePluginTool, requestPluginOperationGrant };
}

beforeEach(() => {
  handlers.clear();
});

describe("ave:mcp:call-tool — sender gate", () => {
  it("rejects an unauthorized sender frame before touching the backend", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const { callFromApp, invokePluginTool } = await setup();
    const handler = handlers.get(CHANNEL)!;

    const result = await handler(
      { senderFrame: { url: "https://evil.example.com/x" } } as never,
      "acme-cards",
      "acme_open",
      {},
    );

    expect(result).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(callFromApp).not.toHaveBeenCalled();
    expect(invokePluginTool).not.toHaveBeenCalled();
    expect(capture.events).toContainEqual(expect.objectContaining({ event: "ipc_sender_refused" }));
  });

  it("rejects a isolated app-resource frame (mutating channel ⇒ host-renderer-only)", async () => {
    const { callFromApp } = await setup();
    const handler = handlers.get(CHANNEL)!;

    const result = await handler(
      { senderFrame: { url: "ave-mcp-app://s-66697874757265/proxy.html?t=fixture" } } as never,
      "acme-cards",
      "acme_open",
      {},
    );

    expect(result).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(callFromApp).not.toHaveBeenCalled();
  });
});

describe("ave:mcp:call-tool — tool-owner == serverId (enforced once, here)", () => {
  it("denies a plugin card asking for a tool its plugin does not own", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const { callFromApp } = await setup();

    const result = await invoke(
      CHANNEL,
      "acme-cards",
      "other_plugin_tool",
      {},
      LOOPBACK_GENERATION,
    );

    expect(result).toEqual({
      ok: false,
      error: "cross-server-call-denied",
      message: "Tool 'other_plugin_tool' is not owned by MCP server 'acme-cards'",
    });
    expect(callFromApp).not.toHaveBeenCalled();
    expect(capture.events).toContainEqual(expect.objectContaining({ event: "mcp_app_cross_server_denied" }));
  });

  it("denies an external card asking for a HOST BUILTIN (no mcpServerId ⇒ not owned)", async () => {
    const { invokePluginTool } = await setup();

    const result = await invoke(CHANNEL, "github", "bash", { command: "rm -rf /" });

    expect(result).toMatchObject({ ok: false, error: "cross-server-call-denied" });
    expect(invokePluginTool).not.toHaveBeenCalled();
  });

  it("denies an external card asking for ANOTHER server's tool", async () => {
    const { deps, invokePluginTool } = await setup();
    deps.toolRegistry.findByName = vi.fn(() => ({
      name: "mcp_gh_query",
      mcpServerId: "gitlab", // registry says a DIFFERENT server owns it
      appInvokable: true,
    })) as never;

    const result = await invoke(CHANNEL, "github", "query", {});

    expect(result).toMatchObject({ ok: false, error: "cross-server-call-denied" });
    expect(invokePluginTool).not.toHaveBeenCalled();
  });

  it("rejects a malformed serverId / tool name without resolving a backend", async () => {
    await setup();
    await expect(invoke(CHANNEL, "", "acme_open", {})).resolves.toMatchObject({
      ok: false,
      error: "invalid-server-id",
    });
    await expect(invoke(CHANNEL, "acme-cards", "  ", {})).resolves.toMatchObject({
      ok: false,
      error: "invalid-tool-name",
    });
  });
});

describe("ave:mcp:call-tool — allowed calls take the gated backend", () => {
  it("routes a plugin card's own tool through PluginRuntime.callFromApp — the APP path, not the panel's callFromUi", async () => {
    const { callFromApp, invokePluginTool } = await setup();

    const result = await invoke(
      CHANNEL,
      "acme-cards",
      "acme_open",
      { id: 7 },
      LOOPBACK_GENERATION,
    );

    expect(result).toEqual({ ok: true, result: "plugin-result" });
    expect(callFromApp).toHaveBeenCalledWith("acme_open", { id: 7 }, {
      appSessionId: "mcp-app:acme-cards:0:0",
      expectedGenerationId: LOOPBACK_GENERATION,
      pagePluginId: "acme-cards",
    });
    expect(invokePluginTool).not.toHaveBeenCalled();
  });

  it("routes an external card's own tool through the gated ToolExecutor delegate (origin: mcp-app)", async () => {
    const { invokePluginTool, callFromApp } = await setup();

    const result = await invoke(CHANNEL, "github", "query", { q: "x" });

    expect(result).toEqual({ ok: true, result: "external-result" });
    expect(invokePluginTool).toHaveBeenCalledWith(
      "mcp_gh_query",
      { q: "x" },
      {
        origin: "mcp-app",
        userAction: false,
        appInvocation: { surface: "mcp-app", sessionId: "mcp-app:github:0:0" },
        expectedMcpServerId: "github",
      },
    );
    expect(callFromApp).not.toHaveBeenCalled();
  });

  it("coerces non-object args to an empty input rather than forwarding junk", async () => {
    const { callFromApp } = await setup();
    await invoke(
      CHANNEL,
      "acme-cards",
      "acme_open",
      "not-an-object",
      LOOPBACK_GENERATION,
    );
    expect(callFromApp).toHaveBeenCalledWith("acme_open", {}, {
      appSessionId: "mcp-app:acme-cards:0:0",
      expectedGenerationId: LOOPBACK_GENERATION,
      pagePluginId: "acme-cards",
    });
  });

  it("keeps a governed write grant inside main and binds it to the Host-minted card session", async () => {
    const { callFromApp, requestPluginOperationGrant } = await setup();

    const result = await invoke(
      CHANNEL,
      "acme-cards",
      "acme_write",
      {
        operation: "update",
        employeeId: "E-7",
      },
      LOOPBACK_GENERATION,
    );

    expect(result).toEqual({ ok: true, result: "plugin-result" });
    expect(requestPluginOperationGrant).toHaveBeenCalledWith({
      pluginId: "acme-cards",
      toolName: "acme_write",
      input: { operation: "update", employeeId: "E-7" },
      appSessionId: "mcp-app:acme-cards:0:0",
      origin: "mcp-app",
      expectedGenerationId: LOOPBACK_GENERATION,
      pagePluginId: "acme-cards",
    });
    expect(callFromApp).toHaveBeenCalledWith(
      "acme_write",
      { operation: "update", employeeId: "E-7" },
      {
        appSessionId: "mcp-app:acme-cards:0:0",
        operationGrantToken: "host-one-shot-token",
        expectedGenerationId: LOOPBACK_GENERATION,
        pagePluginId: "acme-cards",
      },
    );
  });

  it("mints and forwards a one-shot grant for a no-read write", async () => {
    const { callFromApp, requestPluginOperationGrant } = await setup();
    const input = { operation: "reserve", roomId: "R-9" };

    const result = await invoke(
      CHANNEL,
      "acme-cards",
      "acme_write",
      input,
      LOOPBACK_GENERATION,
    );

    expect(result).toEqual({ ok: true, result: "plugin-result" });
    expect(requestPluginOperationGrant).toHaveBeenCalledWith({
      pluginId: "acme-cards",
      toolName: "acme_write",
      input,
      appSessionId: "mcp-app:acme-cards:0:0",
      origin: "mcp-app",
      expectedGenerationId: LOOPBACK_GENERATION,
      pagePluginId: "acme-cards",
    });
    expect(callFromApp).toHaveBeenCalledWith(
      "acme_write",
      input,
      {
        appSessionId: "mcp-app:acme-cards:0:0",
        operationGrantToken: "host-one-shot-token",
        expectedGenerationId: LOOPBACK_GENERATION,
        pagePluginId: "acme-cards",
      },
    );
  });

  it("turns a gate DENIAL into an outcome (never a throw across the IPC)", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const { callFromApp } = await setup();
    callFromApp.mockRejectedValueOnce(new Error("Tool execution denied by user"));

    const result = await invoke(
      CHANNEL,
      "acme-cards",
      "acme_open",
      {},
      LOOPBACK_GENERATION,
    );

    expect(result).toEqual({
      ok: false,
      error: "tool-call-failed",
      message: "Tool execution denied by user",
    });
    expect(capture.events).toContainEqual(expect.objectContaining({ event: "mcp_app_tool_denied" }));
  });
});
