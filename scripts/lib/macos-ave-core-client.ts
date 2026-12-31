// Both trial hosts supervise private children through the same verified launcher.
import { strict as assert } from "node:assert";
import type { ChildProcess } from "node:child_process";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { CoreProcess } from "../../src/main/core-process.js";
import type { createMacosAveCoreLauncher } from "./macos-ave-core-package.mjs";

const deadlineMs = 5000;

type Launcher = ReturnType<typeof createMacosAveCoreLauncher>;
type Refusal = "old-version" | "wrong-key" | "instance-lock";

export function createClient(launcher: Launcher, refusal?: Refusal) {
  const children: ChildProcess[] = [];
  const pings: number[] = [];
  let closed = 0;
  let writes = 0;
  const core = new CoreProcess(launcher.executable, deadlineMs, (file, args, options) => {
    assert.equal(children.length, closed, "Two epochs overlapped");
    const child = launcher.launch(file, args, options);
    const index = children.length;
    children.push(child);
    child.once("close", () => { closed++; });
    if (refusal === "wrong-key") {
      // Change only the bootstrap pipe, leaving the initialize nonce untouched.
      const owner = child.stdio[3];
      assert(owner instanceof Duplex);
      const write = owner.write.bind(owner);
      owner.write = (bytes: Uint8Array) => {
        const mismatch = Buffer.from(bytes);
        mismatch[0] ^= 1;
        return write(mismatch);
      };
    }
    // Count outgoing ping frames per pipe, including any replay before the caller issues a fresh ping.
    assert(child.stdin);
    pings.push(0);
    child.stdin.write = new Proxy(child.stdin.write, {
      apply(write, stream, args) {
        writes++;
        if (typeof args[0] === "string") {
          const frame = JSON.parse(args[0]);
          if (frame.method === "core/ping") pings[index]++;
          if (frame.method === "initialize" && (refusal === "old-version" || refusal === "instance-lock")) {
            // Keep the current frame shape. Only the claimed version or authority changes.
            if (refusal === "old-version") frame.params.protocolVersion = "1";
            else frame.params.host.singleInstanceLock = true;
            args[0] = `${JSON.stringify(frame)}\n`;
          }
        }
        return Reflect.apply(write, stream, args);
      },
    });
    return child;
  });
  return { core, children, pings, get closed() { return closed; }, get writes() { return writes; } };
}

type Client = ReturnType<typeof createClient>;

export async function checkRefusals(launcher: Launcher, clients: Client[]) {
  const [survivor] = clients;
  const pid = survivor.children[0].pid;
  const before = survivor.pings[0];
  const refused: Refusal[] = [];
  for (const fault of ["old-version", "wrong-key", "instance-lock"] as const) {
    const client = createClient(launcher, fault);
    clients.push(client);
    const code = fault === "old-version" ? "protocol-version-mismatch" : "peer-lost";
    await assert.rejects(client.core.start(), { code });
    assert.equal(client.core.state, "failed");
    assert.equal(client.closed, 1);
    assert.equal(client.children[0].exitCode, 1);
    await assert.rejects(client.core.ping(), { code: "channel-closed" });
    await assert.rejects(client.core.start(), /already started/u);
    assert.equal(client.writes, 1);
    await client.core.shutdown();
    refused.push(fault);
    await survivor.core.ping();
  }

  const fresh = createClient(launcher);
  clients.push(fresh);
  await fresh.core.start();
  const { core } = fresh;
  const initialWrites = fresh.writes;
  await assert.rejects(core.windowsQuery("systemDirectory", undefined, deadlineMs), { code: "method-unknown" });
  await assert.rejects(core.windowsProfile(core.epoch, "reserve"), { code: "channel-closed" });
  await assert.rejects(core.sendUploadPart(core.epoch, "a".repeat(32), 0, "trial", new AbortController().signal),
    { code: "channel-closed" });
  const restrictedWrites = fresh.writes - initialWrites;
  assert.equal(restrictedWrites, 0);
  await core.ping();
  await core.shutdown();
  assert.equal(fresh.children[0].exitCode, 0);
  await survivor.core.ping();
  assert.equal(survivor.closed, 0);
  assert.equal(survivor.children[0].pid, pid);
  return { refused, restrictedWrites, survivorPings: survivor.pings[0] - before, freshPings: fresh.pings[0] };
}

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
