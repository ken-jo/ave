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

async function run() {
  assert(app.isPackaged && process.platform === "darwin");
  assert(ending === "quit" || ending === "owner-loss" || ending === "restart");
  app.setActivationPolicy("prohibited");
  app.disableHardwareAcceleration();
  await app.whenReady();
  const appBundle = resolve(process.resourcesPath, "../..");
  const launcher = createMacosAveCoreLauncher({ appBundle, imageSha256: TRIAL_IMAGE_SHA256, allowAdHoc: true });
  const { signing } = launcher.verify();
  assert.equal(signing, "ad-hoc");
  const children: ChildProcess[] = [];
  let closed = 0;
  const core = new CoreProcess(launcher.executable, deadlineMs, (file, args, options) => {
    assert.equal(children.length, closed, "Two epochs overlapped");
    const child = launcher.launch(file, args, options);
    children.push(child);
    child.once("close", () => { closed++; });
    return child;
  });
  const report = (event: string) => {
    writeSync(1, `${JSON.stringify({ event, signing, epoch: core.epoch, pids: children.map(child => child.pid), closed })}\n`);
  };

  await core.start();
  await core.ping();
  if (ending === "owner-loss") {
    report("ready");
    return; // The external runner terminates only this owner, with the core still live.
  }
  if (ending === "restart") {
    const first = children[0];
    assert(first.stdin);
    first.stdin.cork();
    const rejected = assert.rejects(core.ping(), { code: "peer-lost" });
    assert(first.kill("SIGKILL"));
    await rejected;
    const deadline = performance.now() + deadlineMs;
    while (core.state !== "ready" || core.epoch !== 2) {
      assert(performance.now() < deadline, "Replacement did not become ready");
      await delay(10);
    }
    assert.equal(first.signalCode, "SIGKILL");
    await core.ping();
  }

  // A real quit must wait for the receipt and child close before allowing the app to exit.
  app.once("before-quit", event => {
    event.preventDefault();
    void core.shutdown().then(() => {
      assert.equal(core.state, "stopped");
      assert.equal(children.at(-1)?.exitCode, 0);
      assert.equal(closed, children.length);
      report("stopped");
      app.quit();
    }).catch(fail);
  });
  app.quit();
}

function fail(error: unknown) {
  console.error(error);
  app.exit(1);
}

void run().catch(fail);
