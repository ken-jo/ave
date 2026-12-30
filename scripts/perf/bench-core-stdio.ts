// node --import tsx scripts/perf/bench-core-stdio.ts <local cargo build of ave-core>
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { Duplex } from "node:stream";
import { CoreSession } from "../../src/core-protocol/core-session.js";
import { StdioTransport } from "../../src/main/core-stdio-transport.js";
import { CORE_PROTOCOL_VERSION } from "../../src/core-protocol/version.js";

const executable = process.argv[2];
if (!executable) throw new Error("Pass the path of the native/ave-core development build");
const deadlineMs = 5000;
const startup: number[] = [];
const roundTrips: number[] = [];
const shutdown: number[] = [];

async function run(epoch: number, ending: "shutdown" | "owner-loss" | "crash" | "wrong-key") {
  const before = performance.now();
  const child = spawn(resolve(executable), ["--stdio"], {
    windowsHide: true,
    env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
    stdio: ["pipe", "pipe", "inherit", "pipe"],
  });
  let forced = false;
  const watchdog = setTimeout(() => { forced = true; child.kill(); }, 3 * deadlineMs);
  const exited = once(child, "exit");
  // A failed spawn must settle startup even if no pipe ever becomes readable.
  assert(child.stdout && child.stdin);
  const session = new CoreSession(new StdioTransport(child.stdout, child.stdin));
  const owner = child.stdio[3];
  const lost = () => session.close({ code: "peer-lost", message: "Core launch failed" });
  child.once("error", lost);
  void exited.catch(lost);
  try {
    assert(owner instanceof Duplex);
    owner.on("error", lost);
    const key = randomBytes(32);
    owner.write(key);
    const start = session.start({
      deadlineMs, epoch, nonce: (ending === "wrong-key" ? randomBytes(32) : key).toString("hex"),
      latchedBootVerdict: null,
      capabilities: { browser: false, dialogs: false, terminal: "main" },
      host: {
        userDataPath: "", resourcePath: "", systemLocale: "ko", isPackaged: false, execPath: process.execPath,
        appVersion: "dev", secretBackend: "none", singleInstanceLock: false, launch: "headless",
        corpCa: { enabled: false, commonName: "", debugLog: false },
      },
    });
    if (ending === "wrong-key") {
      await assert.rejects(start, { code: "peer-lost" });
    } else {
      await start;
      if (ending === "shutdown") {
        startup.push(performance.now() - before);
        for (let i = 0; i < 50; i++) {
          const at = performance.now();
          await session.ping(deadlineMs);
          roundTrips.push(performance.now() - at);
        }
        await Promise.all(Array.from({ length: 16 }, () => session.ping(deadlineMs)));
        const at = performance.now();
        await session.shutdown(deadlineMs);
        shutdown.push(performance.now() - at);
      } else if (ending === "owner-loss") {
        owner.destroy();
      } else {
        assert(child.kill());
      }
    }
    const [code, signal] = await exited;
    assert.equal(forced, false, "Core did not exit within the watchdog period");
    if (ending === "shutdown") assert.equal(code, 0);
    else {
      assert.notEqual(code, 0);
      if (ending !== "crash") {
        assert.equal(signal, null);
        assert.equal(code, 1);
      }
    }
    await assert.rejects(session.ping(deadlineMs));
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    owner?.destroy();
    session.close();
  }
}

function summary(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = values.length / 2;
  const medianMs = (values[Math.floor(middle)] + values[Math.ceil(middle) - 1]) / 2;
  return { n: values.length, medianMs, p95Ms: values[Math.ceil(values.length * 0.95) - 1] };
}

async function main() {
  await run(1, "wrong-key");
  await run(2, "owner-loss");
  await run(3, "crash");
  for (let epoch = 4; epoch <= 13; epoch++) await run(epoch, "shutdown");
  console.log(JSON.stringify({ protocol: CORE_PROTOCOL_VERSION, startup: summary(startup), ping: summary(roundTrips), shutdown: summary(shutdown) }));
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
