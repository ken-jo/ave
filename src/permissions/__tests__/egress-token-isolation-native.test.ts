import { connect } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { openEgressInvocation, type EgressInvocationOwner } from "../egress-invocations.js";
import { openEgressRelay, startEgressRelayService, stopEgressRelayService, type EgressRelay } from "../egress-relay/relay.js";

const shell: EgressInvocationOwner = {
  kind: "shell", toolName: "bash", toolUseId: undefined, requiresListener: true,
  context: { approvalSurface: "unavailable", workspaceRoot: undefined, sessionId: undefined },
};
const worker: EgressInvocationOwner = { kind: "worker", role: "worker", pluginId: "fixture", instanceId: "worker" };

function request(relay: EgressRelay, credential: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(relay.port, "127.0.0.1", () => {
      socket.write(`CONNECT destination.invalid:443 HTTP/1.1\r\nHost: destination.invalid:443\r\nProxy-Authorization: ${credential}\r\n\r\n`);
    });
    let response = "";
    socket.setTimeout(3000, () => socket.destroy(new Error("Invocation relay did not answer")));
    socket.on("data", (part: Buffer) => { response += part.toString(); });
    socket.once("end", () => resolve(response));
    socket.once("error", reject);
  });
}

afterEach(stopEgressRelayService);

it.each([[shell, worker], [worker, shell]] as const)(
  "does not let another invocation credential acquire the listener's identity",
  async (firstOwner, secondOwner) => {
    const ask = vi.fn<import("../egress-relay/relay.js").EgressRelayAsk>().mockResolvedValue(false);
    startEgressRelayService({ ask });
    const first = openEgressInvocation(firstOwner);
    const second = openEgressInvocation(secondOwner);
    try {
      const firstRelay = await openEgressRelay(first.token);
      const secondRelay = await openEgressRelay(second.token);
      expect(await request(firstRelay, secondRelay.proxyAuthorization)).toContain("407");
      expect(ask).not.toHaveBeenCalled();

      expect(await request(firstRelay, firstRelay.proxyAuthorization)).toContain("403");
      expect(ask).toHaveBeenCalledExactlyOnceWith(
        { host: "destination.invalid", port: 443 },
        expect.objectContaining({ attributionKey: first.token, identity: "listener", phase: "name" }),
      );
    } finally {
      first.release();
      second.release();
    }
  },
);
