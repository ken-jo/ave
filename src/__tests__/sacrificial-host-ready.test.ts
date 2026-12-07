import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { awaitSacrificialHostReady, spawnSacrificialHost } from "./support/sacrificial-host.js";

// The readiness wait ends on the host's ready message, and otherwise fails at once with the reason and the steps reached:
// the host exits, closes its IPC channel while it keeps running, reports a failure, or stays silent past the deadline.
describe("awaitSacrificialHostReady", () => {
  const hosts: ChildProcess[] = [];
  const host = (source: string): ChildProcess => {
    const child = spawnSacrificialHost(source, []);
    hosts.push(child);
    return child;
  };
  afterEach(() => {
    for (const child of hosts.splice(0)) child.kill("SIGKILL");
  });

  it("resolves with the ready value and the steps reported before it", async () => {
    const ready = await awaitSacrificialHostReady<number[]>(host(`process.send({ phase: "one" }); process.send({ ready: [1, 2] }); setInterval(() => {}, 1000);`), 20_000);
    expect(ready.value).toEqual([1, 2]);
    expect(ready.phases.map(({ phase }) => phase)).toEqual(["one"]);
  }, 30_000);

  it("fails at once when the host closes its channel but keeps running", async () => {
    const child = host(`process.send({ phase: "one" }, () => process.disconnect()); setInterval(() => {}, 1000);`);
    await expect(awaitSacrificialHostReady(child, 20_000)).rejects.toThrow(/closed its IPC channel before it was ready; steps reached: one @/u);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  }, 30_000);

  it("fails at once when the host exits, by its exit or its closed channel, whichever comes first", async () => {
    await expect(awaitSacrificialHostReady(host(`process.send({ phase: "one" }, () => process.exit(3));`), 20_000))
      .rejects.toThrow(/(exited \(code 3, signal null\)|closed its IPC channel) before it was ready; steps reached: one @/u);
  }, 30_000);

  it("fails with the host's own reason", async () => {
    await expect(awaitSacrificialHostReady(host(`process.send({ failed: "route unproven" }); setInterval(() => {}, 1000);`), 20_000))
      .rejects.toThrow("The stand-in host failed after none: route unproven");
  }, 30_000);

  it("names the last step reached when the host stays silent past its deadline", async () => {
    const child = host(`process.send({ phase: "one" }); setInterval(() => {}, 1000);`);
    await expect(awaitSacrificialHostReady(child, 8_000)).rejects.toThrow(/not ready within 8000ms; steps reached: one @/u);
  }, 30_000);
});
