import { expect, it, vi } from "vitest";

const transports = vi.hoisted(() => ({
  registerTransportShutdown: vi.fn(),
  maybeStartLocalApiServer: vi.fn(async (_input: Record<string, unknown>) => null),
  stopLocalApiServer: vi.fn(),
  maybeStartTailnetObserverServer: vi.fn(async (_input: Record<string, unknown>) => null),
  stopTailnetObserverServer: vi.fn(),
}));
vi.mock("../app-shutdown.js", () => ({ registerTransportShutdown: transports.registerTransportShutdown }));
vi.mock("../local-api-server.js", () => transports);
vi.mock("../tailnet-surface-server.js", () => transports);
vi.mock("../a2a-loopback-runtime.js", () => ({ createA2ALoopbackRuntime: vi.fn() }));
vi.mock("../conversation-command-port.js", () => ({ createConversationCommandPort: vi.fn(() => ({ kind: "commands" })) }));

import { startCore } from "../start-core.js";

it("owns the stops before any listener starts and gives both listeners one timeline and command owner", async () => {
  const services = {
    conversationLoop: {
      isSessionTransitioning: () => false,
      onSessionTransitionSettled: () => () => undefined,
      getSessionId: () => "session-1",
    },
    tailnetWorkDecisions: {},
  } as unknown as Parameters<typeof startCore>[0];
  const host = { encryption: {}, getMainWindow: () => null, getAppWindows: () => [] } as unknown as Parameters<typeof startCore>[1];
  const others = { stopTelegramBridgeServer: vi.fn(), stopRemoteA2AReceiverServer: vi.fn() };

  const core = startCore(services, host, others);
  try {
    expect(transports.registerTransportShutdown).toHaveBeenCalledExactlyOnceWith({
      stopLocalApiServer: transports.stopLocalApiServer,
      stopTailnetObserverServer: transports.stopTailnetObserverServer,
      ...others,
    });
    expect(transports.maybeStartLocalApiServer).not.toHaveBeenCalled();
    expect(transports.maybeStartTailnetObserverServer).not.toHaveBeenCalled();

    await core.startLocalApi();
    // A host whose pairing setup failed passes null, which must reach the listener instead of the "build your own" default.
    const connections = () => ({ tailnetPairedSharingRuntime: null });
    await core.startTailnetSurface({ connections });
    const { conversationSurfaceRuntime, conversationCommandPort } = core;
    const shared = { conversationSurfaceRuntime, conversationCommandPort };
    expect(transports.maybeStartLocalApiServer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(shared));
    // Without them the local API cannot change settings or plugins, which is the limit of `--serve`.
    for (const key of ["settings", "mutations"]) expect(transports.maybeStartLocalApiServer.mock.lastCall?.[0]).not.toHaveProperty(key);
    expect(transports.maybeStartTailnetObserverServer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...shared, connections }),
    );

    await core.startTailnetSurface();
    expect(transports.maybeStartTailnetObserverServer.mock.lastCall?.[0]).not.toHaveProperty("connections");
  } finally {
    core.conversationSurfaceRuntime.sharedProjection.stop();
  }
});
