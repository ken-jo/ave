// node --import tsx scripts/check-macos-ave-core.ts
// Only this temporary development app and its private cores may be launched or signalled.
import { strict as assert } from "node:assert";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { createPackage, getRawHeader } from "@electron/asar";
import { build } from "esbuild";
import { CORE_PROTOCOL_VERSION } from "../src/core-protocol/version.js";
import { createClient, restart } from "./lib/macos-ave-core-client.js";
import { createMacosAveCoreLauncher, packageMacosAveCore } from "./lib/macos-ave-core-package.mjs";

const appName = "AveCoreTrial";
const endings = ["quit", "owner-loss", "restart", "independent-restart", "shutdown-loss", "client-refusal"] as const;

async function assemble(root: string, appBundle: string) {
  const runtime = createRequire(import.meta.url).resolve("electron/package.json");
  execFileSync("/usr/bin/ditto", [resolve(runtime, "../dist/Electron.app"), appBundle]);
  const contents = join(appBundle, "Contents");
  const resources = join(contents, "Resources");
  const executable = join(contents, "MacOS", appName);
  renameSync(join(contents, "MacOS", "Electron"), executable);
  unlinkSync(join(resources, "default_app.asar"));
  const info = join(contents, "Info.plist");
  for (const key of ["CFBundleExecutable", "CFBundleName", "CFBundleDisplayName", "CFBundleIdentifier"]) {
    const value = key === "CFBundleIdentifier" ? "local.ave.coretrial" : appName;
    execFileSync("/usr/bin/plutil", ["-replace", key, "-string", value, info]);
  }

  const core = packageMacosAveCore({ appBundle });
  const stage = join(root, "stage");
  mkdirSync(stage);
  writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "ave-core-trial", version: "0.0.0", main: "main.cjs" }));
  await build({
    entryPoints: [join(import.meta.dirname, "lib/macos-ave-core-trial.ts")],
    outfile: join(stage, "main.cjs"), bundle: true, platform: "node", format: "cjs", external: ["electron"],
    define: {
      TRIAL_IMAGE_SHA256: JSON.stringify(core.imageSha256),
      "import.meta.url": JSON.stringify("file:///ave/trial-runner.mjs"),
    },
  });
  const archive = join(resources, "app.asar");
  await createPackage(stage, archive);
  const hash = createHash("sha256").update(getRawHeader(archive).headerString).digest("hex");
  const integrity = { "Resources/app.asar": { algorithm: "SHA256", hash } };
  execFileSync("/usr/bin/plutil", ["-replace", "ElectronAsarIntegrity", "-json", JSON.stringify(integrity), info]);
  const options = { appBundle, imageSha256: core.imageSha256 };
  const plist = join(root, "core.plist");
  function seal(entries: string) {
    writeFileSync(plist, `<plist version="1.0"><dict>${entries}</dict></plist>`);
    for (const target of [core.executable, appBundle]) {
      const extra = target === core.executable ? ["--options", "runtime", "--entitlements", plist] : [];
      execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", ...extra, target]);
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", target]);
    }
  }
  // Never launch the negative control. Seal and verify the empty policy before starting any client.
  seal("<key>com.apple.security.app-sandbox</key><true/>");
  const launcher = createMacosAveCoreLauncher({ ...options, allowAdHoc: true });
  assert.throws(() => launcher.verify(), /Unexpected macOS core entitlements/u);
  seal("");
  assert.equal(launcher.verify().signing, "ad-hoc");
  assert.throws(() => createMacosAveCoreLauncher(options).verify(), /Ad hoc signing requires an explicit trial/u);
  return { executable, core: core.executable, imageSha256: core.imageSha256 };
}

function liveBundleProcesses(appBundle: string, pids: readonly number[]) {
  // A zombie may lack its executable path. Check the reported PIDs as well as unreported helpers.
  const rows = execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,comm="], { encoding: "utf8" });
  return rows.split("\n").filter(row => row.includes(`${appBundle}/`) || pids.includes(Number.parseInt(row, 10)));
}

// The runner owns one client outside the app. Both hosts must use this trial's exact image.
async function checkOwnerLoss(
  appBundle: string, trial: Awaited<ReturnType<typeof assemble>>, app: ChildProcess, appCorePid: number, closed: Promise<unknown>,
) {
  const launcher = createMacosAveCoreLauncher({ appBundle, imageSha256: trial.imageSha256, allowAdHoc: true });
  const runner = createClient(launcher);
  const { children, core } = runner;
  try {
    await core.start();
    await core.ping();
    const pid = children[0].pid;
    assert(pid && app.pid && pid !== appCorePid);
    const expected = (child: number, owner: number) => [child, owner, trial.core].join(" ");
    const live = () => liveBundleProcesses(appBundle, [appCorePid, pid])
      .map(row => row.trim().replace(/^([0-9]+)\s+([0-9]+)\s+/u, "$1 $2 "));
    const before = live();
    assert(before.includes(expected(appCorePid, app.pid)), "Missing app-owned core");
    assert(before.includes(expected(pid, process.pid)), "Missing runner-owned core");
    assert(app.kill("SIGKILL"));
    await closed;
    const deadline = performance.now() + 5000;
    while (live().length > 1) {
      assert(performance.now() < deadline, "A process survived its app owner");
      await delay(25);
    }
    assert.deepEqual(live(), [expected(pid, process.pid)]);
    await core.ping();
    const survivorEpoch = core.epoch;
    assert.equal(survivorEpoch, 1);
    const { rejected, replayed } = await restart(runner);
    await core.shutdown();
    assert.equal(children[1].exitCode, 0);
    assert.equal(runner.closed, 2);
    const replacement = children[1].pid;
    assert(replacement && replacement !== pid);
    return { pids: [pid, replacement], checks: { survivorEpoch, recoveredEpoch: core.epoch, rejected, replayed } };
  } finally {
    if (core.state !== "stopped") await core.shutdown();
  }
}

async function run(root: string, appBundle: string, trial: Awaited<ReturnType<typeof assemble>>, ending: typeof endings[number]) {
  const profile = join(root, ending);
  mkdirSync(profile);
  const app = spawn(trial.executable, [`--user-data-dir=${join(profile, "data")}`], {
    cwd: profile, stdio: ["ignore", "pipe", "inherit"],
    env: { HOME: profile, CFFIXED_USER_HOME: profile, TMPDIR: profile, PATH: "/usr/bin:/bin", AVE_TRIAL_ENDING: ending },
  });
  const closed = once(app, "close");
  let timedOut = false;
  const watchdog = setTimeout(() => {
    timedOut = true;
    app.kill("SIGKILL");
  }, 30_000);
  const expected = ending === "client-refusal" ? [1, 1, 1, 1, 1] :
    ending === "independent-restart" ? [2, 1] : ending === "restart" ? [2] : [1];
  let epochs = 0;
  let event: string | undefined;
  let checks: unknown;
  let companion: Awaited<ReturnType<typeof checkOwnerLoss>> | undefined;
  let pids: number[] = [];
  const start = performance.now();
  try {
    for await (const line of createInterface({ input: app.stdout })) {
      const receipt = JSON.parse(line);
      assert.equal(epochs, 0);
      assert.equal(receipt.signing, "ad-hoc");
      event = receipt.event;
      assert.deepEqual(receipt.epochs, expected);
      epochs = expected.reduce((total, count) => total + count, 0);
      if (ending === "client-refusal") {
        checks = receipt.checks;
        assert.deepEqual(checks, {
          refused: ["old-version", "wrong-key", "instance-lock"], restrictedWrites: 0, survivorPings: 4, freshPings: 1,
        });
      } else if (ending === "independent-restart" || ending === "restart") {
        checks = receipt.checks;
        const independent = ending === "independent-restart";
        assert.deepEqual(checks, { rejected: independent ? 8 : 1, replayed: 0, survivorPings: independent ? 8 : 0 });
      }
      pids = receipt.pids;
      assert(Array.isArray(pids) && pids.every(pid => Number.isSafeInteger(pid) && pid > 0));
      assert.equal(pids.length, epochs);
      assert.equal(new Set(pids).size, epochs);
      if (ending === "owner-loss") {
        assert.equal(event, "ready");
        assert.equal(receipt.closed, 0);
        companion = await checkOwnerLoss(appBundle, trial, app, pids[0], closed);
        pids.push(...companion.pids);
      } else {
        assert.equal(event, ending === "shutdown-loss" ? "stop-unconfirmed" : "stopped");
        assert.equal(receipt.closed, epochs);
      }
    }
    const [code, signal] = await closed;
    assert(!timedOut, "The test app reached its watchdog");
    assert(epochs > 0, "The test app did not report completion");
    assert.deepEqual([code, signal], ending === "owner-loss" ? [null, "SIGKILL"] : [0, null]);
    const exited = performance.now();
    let orphanCount = liveBundleProcesses(appBundle, pids).length;
    while (orphanCount > 0) {
      assert(performance.now() - exited < 5000, "A process survived the test app");
      await delay(25);
      orphanCount = liveBundleProcesses(appBundle, pids).length;
    }
    return {
      ending, event, epochs, clientEpochs: expected, checks, runner: companion?.checks,
      orphanCount, elapsedMs: Math.round(performance.now() - start),
    };
  } finally {
    clearTimeout(watchdog);
    if (app.exitCode === null && app.signalCode === null) app.kill("SIGKILL");
    await closed;
  }
}

async function main() {
  assert.equal(process.platform, "darwin");
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ave-core-"));
  const appBundle = join(root, `${appName}.app`);
  try {
    const trial = await assemble(root, appBundle);
    const results = [];
    for (const ending of endings) {
      results.push(await run(root, appBundle, trial, ending));
    }
    console.log(JSON.stringify({
      protocol: CORE_PROTOCOL_VERSION, signing: "ad-hoc", releaseVerification: "rejected", imageSha256: trial.imageSha256,
      ownership: "private-per-client", extraEntitlements: "rejected", results,
    }));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
