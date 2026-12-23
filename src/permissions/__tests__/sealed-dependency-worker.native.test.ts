import AdmZip from "adm-zip";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { openMxcMachineFixture } from "../../__tests__/support/mxc-machine-fixture.js";
import { mxcFixtureBootstrapSha256 } from "../../__tests__/support/mxc-supervisor-install.js";
import { assertSealedWorkerHomeAncestors } from "../../__tests__/support/sealed-worker-home.js";
import { createSealedWorkerParentIntent } from "../../__tests__/support/sealed-worker-parent.js";
import { planWindowsSandbox } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { currentDependencyPlatform, selectDependencyArtifact } from "../../plugins/dependencies/declaration.js";
import { pluginDependencyStore } from "../../plugins/dependencies/host.js";
import { spawnMxcPluginChild } from "../../plugins/isolation/mxc-plugin-child.js";
import { prepareMxcPluginChildLaunch } from "../../plugins/isolation/mxc-plugin-child-launch.js";
import { _resetAveHomePrivacyForTest, aveHome } from "../../shared/ave-home.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { assertMxcHolderRuntime } from "../mxc-extension-process.js";
import { liveMxcPluginChildHolder } from "../mxc-holder-lifetime.js";
import { establishMxcRuntimeRoot } from "../mxc-runtime-root.js";
import { assertHostWxcExecPin, getHostWxcExecIdentity } from "../mxc-windows.js";
import { __resetWindowsSandboxSubstrateForTest, setWindowsSandboxSubstrate } from "../sandbox-capability.js";
import { resolveDependencyCommand, type WindowsDependencyWorker } from "../sealed-dependency-worker.js";
import { publishWindowsExtensionBootLauncher } from "../windows-extension-start-integrity.js";
import { runWithWindowsMxcWorkerParent, spawnWorker, waitForPluginWorkersStopped, type OutputOnlyWorker } from "../worker-spawn.js";

vi.unmock("../../shared/windows-boot-path-facts.js");

const PLUGIN_ID = "sealed-worker";
const PROBE = [
  'const path = require("node:path");',
  'const dll = path.join(path.dirname(process.execPath), "probe.dll");',
  'const addon = { exports: {} };',
  'process.dlopen(addon, dll);',
  'if (typeof addon.exports.config !== "function") throw Error("Library initialization failed");',
  'console.log("loaded");',
  'process.stdin.resume();',
].join(" "); // The container requires a single-line argument for -e.

async function sealProbe(executable: string): Promise<WindowsDependencyWorker> {
  const native = createRequire(import.meta.url);
  native("koffi");
  const library = Object.keys(native.cache).find(file => file.endsWith("\\koffi.node"));
  const platform = currentDependencyPlatform();
  if (!library || !platform) throw new Error("Missing native library fixture");
  const archive = new AdmZip();
  archive.addFile("bin/node.exe", readFileSync(executable));
  archive.addFile("bin/probe.dll", readFileSync(library));
  const bytes = archive.toBuffer();
  const artifact = { url: "https://example.org/probe.zip", sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length, archive: "zip" as const, executables: { probe: "bin/node.exe" } };
  const declaration = { id: "probe", license: "MIT", sourceUrl: artifact.url, artifacts: { [platform]: artifact } };
  const selection = selectDependencyArtifact(declaration, platform);
  if (selection.kind !== "artifact") throw new Error("Missing native artifact fixture");
  const store = pluginDependencyStore();
  const record = await store.seal(PLUGIN_ID, selection.selected, async () => bytes);
  await store.commit(PLUGIN_ID, [record]);
  const dependency = await resolveDependencyCommand(PLUGIN_ID, {
    runtimeDependencies: [declaration], requires: { minAppVersion: "0.17.0" },
  }, { dependency: "probe", executable: "probe" });
  if ("verifyBeforeLaunch" in dependency) throw new Error("Expected a supervisor binding");
  expect(dependency.pin.treeDigest).toBe(record.treeDigest);
  expect(dependency.pin.image).toBe(join(store.rootOf(PLUGIN_ID, "probe", record.sealKey), "bin", "node.exe"));
  return dependency;
}

function flipLastByte(image: string): void {
  chmodSync(image, 0o644);
  try {
    const fd = openSync(image, "r+");
    try {
      const offset = fstatSync(fd).size - 1;
      const byte = Buffer.alloc(1);
      expect(readSync(fd, byte, 0, 1, offset)).toBe(1);
      byte[0] ^= 1;
      expect(writeSync(fd, byte, 0, 1, offset)).toBe(1);
    } finally { closeSync(fd); }
  } finally { chmodSync(image, 0o555); }
}

class MxcUnavailableError extends Error {}

describe.runIf(process.platform === "win32")("sealed dependency worker", () => {
  let started: number;
  const mark = (stage: string) => console.info("Sealed worker %s at %d ms", stage, Math.round(performance.now() - started));
  const source = { resourcePath: join(process.cwd(), "resources"), isPackaged: false };
  const executable = process.execPath;
  let mxc: Awaited<ReturnType<typeof requireMxcCapability>> | MxcUnavailableError;
  let fixture: Awaited<ReturnType<typeof openMxcMachineFixture>>;
  let root: string;
  let dependency: WindowsDependencyWorker;
  let child: Awaited<ReturnType<typeof spawnMxcPluginChild>> | undefined;
  let worker: OutputOnlyWorker | undefined;
  let relay = false;
  // A timed-out beforeAll keeps running; anything it acquires after teardown is released here.
  let tornDown = false;

  beforeAll(async () => {
    started = performance.now();
    configureHostResources(source);
    // Only the test context can report a missing container API as a skip.
    try {
      mxc = await requireMxcCapability(reason => { throw new MxcUnavailableError(String(reason)); });
    } catch (error) {
      if (!(error instanceof MxcUnavailableError)) throw error;
      mxc = error;
      return;
    }
    assertSealedWorkerHomeAncestors(aveHome());
    const opened = await openMxcMachineFixture(
      "Ave-Sealed-",
      process.env.AVE_TEST_NODE_EXEC_PATH ?? executable,
      { retirementOwner: "caller" },
    );
    if (tornDown) return opened.dispose();
    fixture = opened;
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "sealed-worker-")));
    protectAveHomeFixture(aveHome());
    await initializeAveHomeFixture(aveHome());
    mark("fixture ready");
    dependency = await sealProbe(fixture.executable);
    mark("dependency sealed");
  }, 60_000);

  afterAll(async () => {
    tornDown = true;
    mark("teardown started");
    try {
      worker?.stop();
      await waitForPluginWorkersStopped(PLUGIN_ID);
      child?.link.terminate("sealed worker teardown");
      await child?.waitForExit();
    } finally {
      try {
        publishWindowsExtensionBootLauncher(undefined);
        process.execPath = executable;
        configureHostResources(source);
        __resetWindowsSandboxSubstrateForTest();
        vi.unstubAllGlobals();
        if (relay) await stopEgressRelayService();
      } finally {
        try {
          _resetAveHomePrivacyForTest();
          if (root) rmSync(root, { recursive: true, force: true });
        } finally {
          await fixture?.dispose();
          mark("teardown finished");
        }
      }
    }
  });

  it("loads a sealed sibling library inside a container and refuses an executable changed after resolution", async context => {
    if (mxc instanceof MxcUnavailableError) return context.skip(mxc.message);
    establishMxcRuntimeRoot();
    process.execPath = fixture.executable;
    configureHostResources({ resourcePath: fixture.resources, isPackaged: true });
    vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", mxcFixtureBootstrapSha256(fixture.resources));
    const identity = getHostWxcExecIdentity();
    assertHostWxcExecPin(identity);
    publishWindowsExtensionBootLauncher(identity);
    await assertMxcHolderRuntime();
    const { substrate } = planWindowsSandbox({
      shellRequested: false, workerRequested: true, mxc, extensionMxc: { state: "available" }, windowsBuild: null,
    });
    expect(substrate.extensionPlan).toMatchObject({ selectedBackend: "mxc", readiness: "ready" });
    setWindowsSandboxSubstrate(substrate);
    startEgressRelayService({ ask: async () => false });
    relay = true;
    const cwd = join(root, "generation");
    mkdirSync(cwd);
    const system = windowsSystemRoot();
    const intent = createSealedWorkerParentIntent(PLUGIN_ID, fixture.executable, cwd, {
      SYSTEMROOT: system, PATH: join(system, "System32"),
    });
    const launch = await prepareMxcPluginChildLaunch({ ...intent, pluginDataDir: join(root, "data") });
    mark("parent prepared");
    child = await spawnMxcPluginChild(launch, intent);
    mark("parent ready");
    const parent = liveMxcPluginChildHolder(PLUGIN_ID);
    if (parent?.confinement !== "windows-mxc") throw new Error("Missing confined parent");
    const launchProbe = () => runWithWindowsMxcWorkerParent(parent, () => spawnWorker({
      pluginId: PLUGIN_ID, workerId: "probe", control: "output-only-v1", command: dependency.pin.image, args: ["-e", PROBE],
    }), undefined, undefined, dependency);
    worker = await launchProbe();
    mark("worker ready");
    const running = worker;
    await new Promise<void>((resolve, reject) => {
      let output = "";
      running.onStdout(chunk => {
        output += chunk;
        if (output.trim() === "loaded") resolve();
      });
      running.onExit(() => reject(new Error("Worker exited before loading the sibling library")));
    });
    worker.stop();
    await waitForPluginWorkersStopped(PLUGIN_ID);
    worker = undefined;
    mark("worker stopped");

    // Reuse the resolved binding. Keep the file identity, length and read-only attribute so the
    // launch must check the installed bytes against the original digest.
    flipLastByte(dependency.pin.image);
    mark("installed executable changed");
    try {
      await expect(launchProbe().then(result => { worker = result; })).rejects.toMatchObject({
        code: "dependency-seal-mismatch", message: "The installed worker dependency does not match its seal.",
      });
      mark("mismatch refused");
    } finally { flipLastByte(dependency.pin.image); }
  });
});
