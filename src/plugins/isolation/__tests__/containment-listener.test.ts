import { connect, createServer, type Server } from "node:net";
import { expect, it, vi } from "vitest";
import { bindContainmentListener } from "./containment-listener.js";

function close(server: Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()));
}

function connectTo(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("error", reject);
    socket.once("connect", () => { socket.destroy(); resolve(); });
  });
}

it("keeps concurrent containment listeners on different reachable ports", async () => {
  const first = createServer();
  const second = createServer();
  try {
    const [firstPort, secondPort] = await Promise.all([
      bindContainmentListener(first, [60080, 60089]),
      bindContainmentListener(second, [60080, 60089]),
    ]);
    expect(firstPort).not.toBe(secondPort);
    await Promise.all([connectTo(firstPort), connectTo(secondPort)]);
  } finally {
    await Promise.all([close(first), close(second)]);
  }
});

it("binds again when the assigned port is in the permit range", async () => {
  const server = createServer();
  const address = server.address.bind(server);
  const start = 60080;
  const bound = vi.spyOn(server, "address").mockReturnValueOnce({ address: "127.0.0.1", family: "IPv4", port: start });
  try {
    const port = await bindContainmentListener(server, [start, start]);
    expect(bound.mock.calls.length).toBeGreaterThan(1);
    expect(port).not.toBe(start);
    expect(address()).toMatchObject({ port });
  } finally {
    await close(server);
  }
});

it("gives up after bounded attempts and leaves no listener bound", async () => {
  const server = createServer();
  const bound = vi.spyOn(server, "address");
  try {
    await expect(bindContainmentListener(server, [1, 65535])).rejects.toThrow(/outside the proxy permit range/);
    expect(bound).toHaveBeenCalledTimes(16);
    expect(server.listening).toBe(false);
  } finally {
    await close(server);
  }
});
