/** The tunnel between own computers, held by the ngrok that the person installed and signed in to. */
import { hostname } from "node:os";
import type { OwnComputerTunnelHost } from "./own-computer-tunnel.js";
import { startNgrokTunnel, stopNgrokTunnel } from "./ngrok-tunnel.js";

const FEATURE = "worker-link";

export const ngrokComputerHost: OwnComputerTunnelHost = {
  computerName: hostname(),
  async start({ port }) {
    try {
      return await startNgrokTunnel({ port, feature: FEATURE });
    } catch (error) {
      // A failed start can leave ngrok running; the port it leads to is given up next.
      await stopNgrokTunnel(FEATURE);
      throw error;
    }
  },
};
