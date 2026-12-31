// Both trial hosts supervise private children through the same verified launcher.
import { strict as assert } from "node:assert";
import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { CoreProcess } from "../../src/main/core-process.js";
import type { createMacosAveCoreLauncher } from "./macos-ave-core-package.mjs";

const deadlineMs = 5000;

export function createClient(launcher: ReturnType<typeof createMacosAveCoreLauncher>) {
  const children: ChildProcess[] = [];
  const pings: number[] = [];
  let closed = 0;
  const core = new CoreProcess(launcher.executable, deadlineMs, (file, args, options) => {
    assert.equal(children.length, closed, "Two epochs overlapped");
    const child = launcher.launch(file, args, options);
    const index = children.length;
    children.push(child);
    child.once("close", () => { closed++; });
    // Count outgoing ping frames per pipe, including any replay before the caller issues a fresh ping.
    assert(child.stdin);
    pings.push(0);
    child.stdin.write = new Proxy(child.stdin.write, {
      apply(write, stream, args) {
        if (JSON.parse(args[0]).method === "core/ping") pings[index]++;
        return Reflect.apply(write, stream, args);
      },
    });
    return child;
  });
  return { core, children, pings, get closed() { return closed; } };
}

type Client = ReturnType<typeof createClient>;

export function holdPings({ core, children }: Client, count: number) {
  const { stdin } = children[0];
  assert(stdin);
  stdin.cork();
  return Promise.all(Array.from({ length: count }, () => assert.rejects(core.ping(), { code: "peer-lost" })));
}

export async function restart(primary: Client, peer?: Client) {
  const { core, children, pings } = primary;
  const count = peer ? 8 : 1;
  const before = pings[0];
  assert(before > 0);
  const pending = holdPings(primary, count);
  assert.equal(pings[0], before + count);
  assert(children[0].kill("SIGKILL"));
  const unaffected = peer ? Array.from({ length: count }, () => peer.core.ping()) : [];
  const [rejected] = await Promise.all([pending, Promise.all(unaffected)]);
  const deadline = performance.now() + deadlineMs;
  while (core.state !== "ready" || core.epoch !== 2) {
    assert(performance.now() < deadline, "Replacement did not become ready");
    await delay(10);
  }
  assert.equal(children[0].signalCode, "SIGKILL");
  assert.equal(primary.closed, 1);
  const replayed = pings[1];
  assert.equal(replayed, 0);
  if (peer) {
    await peer.core.ping();
    assert.equal(peer.core.epoch, 1);
    assert.equal(peer.closed, 0);
    await peer.core.shutdown();
    assert.equal(peer.children[0].exitCode, 0);
  }
  await core.ping();
  assert.equal(pings[1], 1);
  return { rejected: rejected.length, replayed, survivorPings: unaffected.length };
}
