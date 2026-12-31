// node --import tsx scripts/check-core-stdio.ts <local cargo build of ave-core>
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { CoreProcess } from "../src/main/core-process.js";
import { CORE_PROTOCOL_VERSION } from "../src/core-protocol/version.js";

const executable = process.argv[2];
if (!executable) throw new Error("Pass the path of the native/ave-core development build");
const deadlineMs = 5000;
const startup: number[] = [];
const roundTrips: number[] = [];
const shutdown: number[] = [];

async function waitUntil(done: () => boolean) {
  const end = performance.now() + deadlineMs;
  while (!done()) {
    assert(performance.now() < end, "Core did not settle");
    await delay(5);
  }
}

async function run(ending: "shutdown" | "crash" | "wrong-key" | "replacement-refused") {
  const children: ChildProcess[] = [];
  let closed = 0;
  let forced = false;
  const core = new CoreProcess(resolve(executable), deadlineMs, (file, args, options) => {
    assert.equal(closed, children.length, "Replacement started before previous child closed");
    const child = spawn(file, args, options);
    children.push(child);
    const watchdog = setTimeout(() => {
      forced = true;
      child.kill("SIGKILL");
    }, 3 * deadlineMs);
    child.once("close", () => {
      clearTimeout(watchdog);
      closed++;
    });
    const owner = child.stdio[3];
    assert(owner instanceof Duplex);
    if (ending === "wrong-key" || (ending === "replacement-refused" && children.length === 2)) {
      // Corrupt just the owner pipe, not the initialize request.
      const write = owner.write.bind(owner);
      owner.write = () => write(Buffer.alloc(32));
    }
    return child;
  }, process.platform === "win32" && ending === "crash"
    ? Buffer.from("C:\\ave-core-protocol-fixture", "utf16le").toString("hex") : undefined);
  const before = performance.now();
  try {
    if (ending === "wrong-key") {
      await assert.rejects(core.start(), { code: "peer-lost" });
      assert.equal(core.state, "failed");
      assert.equal(children[0].exitCode, 1);
      assert.equal(children.length, 1);
      return;
    }
    await core.start();
    if (ending === "shutdown") {
      startup.push(performance.now() - before);
      for (let i = 0; i < 50; i++) {
        const at = performance.now();
        await core.ping();
        roundTrips.push(performance.now() - at);
      }
      await Promise.all(Array.from({ length: 16 }, () => core.ping()));
      const at = performance.now();
      await core.shutdown();
      shutdown.push(performance.now() - at);
      assert.equal(children[0].exitCode, 0);
      assert.equal(children.length, 1);
      return;
    }

    for (let i = 0; i < 4; i++) {
      const child = children[i];
      assert.equal(core.epoch, i + 1);
      const exited = once(child, "exit");
      // Hold a pending call in the old epoch. It must reject, never transfer.
      assert(child.stdin && child.stdio[3]);
      child.stdin.cork();
      const pending = assert.rejects(process.platform === "win32"
        ? core.windowsQuery("systemDirectory", undefined, deadlineMs)
        : core.ping(), { code: "peer-lost" });
      if (i === 0) child.stdio[3].destroy();
      else assert(child.kill());
      const [code, signal] = await exited;
      await pending;
      assert.notEqual(code, 0);
      if (i === 0) {
        assert.equal(signal, null);
        assert.equal(code, 1);
      }
      if (ending === "replacement-refused" || i === 3) {
        await waitUntil(() => core.state === "failed");
        assert.equal(closed, ending === "replacement-refused" ? 2 : 4);
        break;
      }
      await waitUntil(() => core.state === "ready" && core.epoch === i + 2);
      await core.ping();
      if (process.platform === "win32") {
        const system = await core.windowsQuery("systemDirectory", undefined, deadlineMs);
        assert(system);
        const drive = system.slice(0, 2);
        const values = await Promise.all(Array.from({ length: 16 }, () => core.windowsQuery("dosDevice", drive, deadlineMs)));
        assert(values[0] && values.every(mapping => mapping === values[0]));
        assert(Number(await core.windowsQuery("oemCodePage", undefined, deadlineMs)) > 0);
        const transaction = "a".repeat(32);
        const grant = { operation: "grant", transaction, deadlineMs } as const;
        await assert.rejects(core.windowsConfiguration(core.epoch - 1, grant), { code: "channel-closed" });
        assert.deepEqual(await core.windowsConfiguration(core.epoch, grant), { transaction, status: "refused" });
        await assert.rejects(core.windowsQuery("dosDevice", "X:/invalid", deadlineMs), { code: "frame-malformed" });
        await core.ping();
      } else {
        await assert.rejects(core.windowsQuery("systemDirectory", undefined, deadlineMs), { code: "method-unknown" });
      }
    }
  } finally {
    await core.shutdown();
    await assert.rejects(core.ping());
    assert.equal(closed, children.length);
    assert.equal(forced, false, "Core did not exit within the watchdog period");
  }
}

function summary(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = values.length / 2;
  const medianMs = (values[Math.floor(middle)] + values[Math.ceil(middle) - 1]) / 2;
  return { n: values.length, medianMs, p95Ms: values[Math.ceil(values.length * 0.95) - 1] };
}

async function checkIndependentClose() {
  const start = () => new CoreProcess(resolve(executable), deadlineMs, (file, args, options) =>
    spawn(file, args, options), undefined, true);
  const first = start();
  const survivor = start();
  try {
    await first.start();
    await survivor.start();
    // If the elected owner inherited any first-client pipe, Node waits
    // for the surviving client before it can report the first close.
    await first.shutdown();
    await survivor.ping();
    assert.equal(survivor.epoch, 1);
  } finally {
    await Promise.allSettled([first.shutdown(), survivor.shutdown()]);
  }
}

async function main() {
  if (process.platform === "win32") await checkIndependentClose();
  await run("wrong-key");
  await run("replacement-refused");
  await run("crash");
  for (let n = 0; n < 10; n++) await run("shutdown");
  console.log(JSON.stringify({ protocol: CORE_PROTOCOL_VERSION, startup: summary(startup), ping: summary(roundTrips), shutdown: summary(shutdown) }));
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
