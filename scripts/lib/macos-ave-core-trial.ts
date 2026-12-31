// Private main entry point for the packaged lifecycle check. It loads no app services or renderer.
import { strict as assert } from "node:assert";
import type { ChildProcess } from "node:child_process";
import { writeSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app } from "electron";
import { CoreProcess } from "../../src/main/core-process.js";
import { createMacosAveCoreLauncher } from "./macos-ave-core-package.mjs";

// The packager embeds the build's image identity in the signed archive.
declare const TRIAL_IMAGE_SHA256: string;

const deadlineMs = 5000;
const ending = process.env.AVE_TRIAL_ENDING;

function createClient(launcher: ReturnType<typeof createMacosAveCoreLauncher>) {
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

function holdPings({ core, children }: Client, count: number) {
  const { stdin } = children[0];
  assert(stdin);
  stdin.cork();
  return Promise.all(Array.from({ length: count }, () => assert.rejects(core.ping(), { code: "peer-lost" })));
}

async function restart(primary: Client, peer?: Client) {
  const { core, children, pings } = primary;
  const count = peer ? 8 : 1;
  const pending = holdPings(primary, count);
  assert.equal(pings[0], count + 1);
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

async function run() {
  assert(app.isPackaged && process.platform === "darwin");
  assert(ending === "quit" || ending === "owner-loss" || ending === "restart" ||
    ending === "independent-restart" || ending === "shutdown-loss");
  app.setActivationPolicy("prohibited");
  app.disableHardwareAcceleration();
  await app.whenReady();
  const appBundle = resolve(process.resourcesPath, "../..");
  const launcher = createMacosAveCoreLauncher({ appBundle, imageSha256: TRIAL_IMAGE_SHA256, allowAdHoc: true });
  const { signing } = launcher.verify();
  assert.equal(signing, "ad-hoc");
  const primary = createClient(launcher);
  const peer = ending === "independent-restart" ? createClient(launcher) : undefined;
  const clients = peer ? [primary, peer] : [primary];
  const report = (event: "ready" | "stopped" | "stop-unconfirmed", checks?: Awaited<ReturnType<typeof restart>>) => {
    const pids = clients.flatMap(c => c.children.map(child => child.pid));
    const epochs = clients.map(c => c.core.epoch);
    const closed = clients.reduce((total, c) => total + c.closed, 0);
    writeSync(1, `${JSON.stringify({ event, signing, epochs, pids, closed, checks })}\n`);
  };

  await Promise.all(clients.map(async ({ core }) => {
    await core.start();
    await core.ping();
  }));
  if (ending === "owner-loss") {
    report("ready");
    return; // The external runner terminates only this owner, with the core still live.
  }
  const recovery = ending === "restart" || ending === "independent-restart" ? await restart(primary, peer) : undefined;
  const { core, children } = primary;
  async function quit() {
    if (ending === "shutdown-loss") {
      const pending = holdPings(primary, 1);
      const shutdown = assert.rejects(core.shutdown(), { code: "peer-lost" });
      assert.equal(core.state, "stopping");
      assert(children[0].kill("SIGKILL"));
      await Promise.all([pending, shutdown]);
      assert.equal(children[0].signalCode, "SIGKILL");
    } else {
      await core.shutdown();
      assert.equal(children.at(-1)?.exitCode, 0);
    }
    if (recovery) assert.equal(primary.pings[1], 1, "Unexpected ping during shutdown");
    assert.equal(core.state, "stopped");
    assert.equal(primary.closed, children.length);
    report(ending === "shutdown-loss" ? "stop-unconfirmed" : "stopped", recovery);
    app.quit();
  }

  app.once("before-quit", event => {
    event.preventDefault();
    void quit().catch(fail);
  });
  app.quit();
}

function fail(error: unknown) {
  console.error(error);
  app.exit(1);
}

void run().catch(fail);
