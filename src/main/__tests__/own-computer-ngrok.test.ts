import { expect, it, vi } from "vitest";

const ngrok = vi.hoisted(() => ({ isNgrokInstalled: vi.fn(() => true), startNgrokTunnel: vi.fn(), stopNgrokTunnel: vi.fn(async () => undefined) }));
vi.mock("../ngrok-tunnel.js", () => ngrok);

import { ngrokComputerHost } from "../own-computer-ngrok.js";

it("starts and ends the one tunnel under its own name, and passes on why it failed", async () => {
  const failure = Object.assign(new Error("ngrok tunnel: not-signed-in"), { code: "not-signed-in" });
  ngrok.startNgrokTunnel.mockRejectedValue(failure);
  await expect(ngrokComputerHost.start({ port: 4321 })).rejects.toBe(failure);
  expect(ngrok.startNgrokTunnel).toHaveBeenCalledWith({ port: 4321, feature: "worker-link" });
  await ngrokComputerHost.stop();
  expect(ngrok.stopNgrokTunnel).toHaveBeenCalledWith("worker-link");
});
