/** The tunnel between own computers, held by the ngrok that the person installed and signed in to. */
import { hostname } from "node:os";
import type { OwnComputerTunnelHost } from "./own-computer-tunnel.js";
import { isNgrokInstalled, startNgrokTunnel, stopNgrokTunnel } from "./ngrok-tunnel.js";

const FEATURE = "worker-link";

export const ngrokComputerHost: OwnComputerTunnelHost = {
  computerName: hostname(),
  isInstalled: isNgrokInstalled,
  start: ({ port }) => startNgrokTunnel({ port, feature: FEATURE }),
  stop: () => stopNgrokTunnel(FEATURE),
};
