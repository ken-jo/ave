import { createServer } from "node:net";
import { expect, it } from "vitest";
import { isTailnetListenerPort, reserveTailnetListenerPort } from "../../shared/tailnet-listener-port.js";
import { bindHostProxyLoopback, holdSeatbeltLocalPortPolicy } from "../seatbelt-local-ports.js";

it("rolls back a late Tailnet reservation until every affected shell profile is released", () => {
  const existingPort = 31_988;
  const latePort = 31_989;
  const releaseExisting = reserveTailnetListenerPort(existingPort);
  const first = holdSeatbeltLocalPortPolicy(31_990, [31_991]);
  const second = holdSeatbeltLocalPortPolicy(31_992, []);
  try {
    expect(first.reservedPorts).toEqual(expect.arrayContaining([existingPort, 31_990, 31_991]));
    expect(second.reservedPorts).toEqual(expect.arrayContaining([existingPort, 31_990]));
    releaseExisting();
    reserveTailnetListenerPort(existingPort)();
    expect(() => reserveTailnetListenerPort(31_990)).toThrow("isolated command block");
    expect(() => reserveTailnetListenerPort(latePort)).toThrow("isolated command block");
    expect(isTailnetListenerPort(latePort)).toBe(false);
    first.release();
    expect(() => reserveTailnetListenerPort(latePort)).toThrow("isolated command block");
    second.release();
    reserveTailnetListenerPort(latePort)();
  } finally {
    first.release();
    second.release();
    releaseExisting();
  }
});

it.runIf(process.platform === "darwin")("reserves proxy ports for existing and subsequent proxy listeners", async () => {
  const before = createServer();
  const after = createServer();
  const beforePort = await bindHostProxyLoopback(before);
  const policy = holdSeatbeltLocalPortPolicy(31_991, []);
  try {
    expect(policy.reservedPorts).toContain(beforePort);
    const afterPort = await bindHostProxyLoopback(after);
    expect(policy.reservedPorts).toContain(afterPort);
    expect(afterPort).not.toBe(beforePort);
  } finally {
    policy.release();
    await Promise.all([before, after].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
});
