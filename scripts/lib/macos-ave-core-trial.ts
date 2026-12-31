// Private main entry point for the packaged lifecycle check. It loads no app services or renderer.
import { strict as assert } from "node:assert";
import { writeSync } from "node:fs";
import { resolve } from "node:path";
import { app } from "electron";
import { checkRefusals, createClient, holdPings, restart } from "./macos-ave-core-client.js";
import { createMacosAveCoreLauncher } from "./macos-ave-core-package.mjs";

// The packager embeds the build's image identity in the signed archive.
declare const TRIAL_IMAGE_SHA256: string;

const ending = process.env.AVE_TRIAL_ENDING;

async function run() {
  assert(app.isPackaged && process.platform === "darwin");
  assert(ending === "quit" || ending === "owner-loss" || ending === "restart" ||
    ending === "independent-restart" || ending === "shutdown-loss" || ending === "client-refusal");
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
  const report = (event: "ready" | "stopped" | "stop-unconfirmed", checks?: Awaited<ReturnType<typeof restart | typeof checkRefusals>>) => {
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
  const refusals = ending === "client-refusal" ? await checkRefusals(launcher, clients) : undefined;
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
    report(ending === "shutdown-loss" ? "stop-unconfirmed" : "stopped", recovery ?? refusals);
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
