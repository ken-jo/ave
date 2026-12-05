import { permissionSettingsPath } from "../../../permissions/permission-settings-store.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeAsrtSandbox, isAsrtSandboxActive, resetAsrtSandbox } from "../../../permissions/asrt-sandbox.js";
import { LINUX_HOLDER_ROUTE, provenLinuxHolderRouteFixture } from "../../../__tests__/support/linux-holder-route.js";
import { MAC_HOLDER_ROUTE, provenMacHolderRoute } from "../../../__tests__/support/mac-holder-route.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { buildSafeChildEnv } from "../../../tools/safe-env.js";
import { __resetSandboxRequestedAtBootForTest, setPluginWorkerConfinementRequestedAtBoot } from "../../../permissions/sandbox-capability.js";
import { spawnWorker, type SpawnedWorker } from "../../../permissions/worker-spawn.js";
import { prepareMxcPluginChildLaunch } from "../../isolation/mxc-plugin-child-launch.js";
import { spawnMxcPluginChild, type MxcPluginChild } from "../../isolation/mxc-plugin-child.js";
import { derivePluginChildEnvelope } from "../../isolation/out-of-process-plugin.js";
import { requireSandboxCases } from "../../isolation/__tests__/sandbox-cases.js";
import { PluginRuntime, createNoopHostApiForTests } from "../../runtime.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { resolvePluginSocketDir } from "../../plugin-storage-layout.js";
import { pluginChildEntryPath } from "../../../__tests__/support/plugin-child-entry.js";

vi.mock("../../../main/default-workspace-root.js", async (actual) =>
  (await import("../../../__tests__/support/holder-test-workspace.js")).holderTestWorkspaceRoot(await actual()));

const PLUGIN_ID = "sandbox-candidate";
withSourceHostResources();
let root: string | undefined;
let route: { release(): Promise<void> } | undefined;
let child: MxcPluginChild | undefined;
let worker: SpawnedWorker | undefined;

class RunningSandboxRuntime extends PluginRuntime {
  register(path: string, pluginRoot: string, dataDir: string) {
    return this.registerSandboxEnvelope(PLUGIN_ID, [{ path, access: "write" }], pluginRoot, dataDir);
  }

  attach(stop: () => Promise<void>, stopWorker: () => void): void {
    this.plugins.set(PLUGIN_ID, {
      manifest: { id: PLUGIN_ID, name: "Sandbox Candidate", version: "1.0.0", entry: "index.mjs", description: "test", tools: [] },
      instance: { handlers: {}, stop },
      methods: new Map(),
      hostEffects: { retire: () => { stopWorker(); return []; } },
    } as never);
  }

  failureKind(): string | undefined {
    return this.loadFailureInfo.get(PLUGIN_ID)?.installFailureKind;
  }
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (existsSync(path) && readFileSync(path, "utf8").includes("ready")) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`confined process did not open ${path}`);
}

afterEach(async () => {
  worker?.stop();
  child?.link.terminate("test cleanup");
  await child?.waitForExit();
  await route?.release();
  if (isAsrtSandboxActive()) await resetAsrtSandbox();
  __resetSandboxRequestedAtBootForTest();
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
  child = undefined;
  worker = undefined;
  route = undefined;
});

describe("real sandbox ceiling withdrawal", () => {
  for (const retarget of [false, true]) {
    it.runIf(MAC_HOLDER_ROUTE || LINUX_HOLDER_ROUTE)(
      retarget
        ? "retires a child and worker with open files after their granted directory is retargeted"
        : "retires a confined child and a delegated worker holding the withdrawn directory",
      async (context) => {
        await requireSandboxCases(context);
        root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-sr-")));
        const home = join(root, "home");
        vi.stubEnv("AVE_HOME", home);
        const approved = join(root, "approved");
        const other = join(root, "other");
        const chosen = retarget ? join(approved, "index") : approved;
        const held = join(approved, "held");
        const pluginRoot = join(home, "plugins", PLUGIN_ID);
        const dataDir = join(pluginRoot, "data");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(resolvePluginSocketDir(dataDir), { recursive: true, mode: 0o700 });
        const childRoot = join(chosen, "child");
        const workerRoot = join(chosen, "worker");
        mkdirSync(childRoot, { recursive: true });
        mkdirSync(workerRoot, { recursive: true });
        if (retarget) mkdirSync(other, { recursive: true });
        const settingsPath = permissionSettingsPath(home);
        mkdirSync(join(home, "config"), { mode: 0o700 });
        writeFileSync(settingsPath, JSON.stringify({ permissions: { additionalDirectories: retarget ? [approved, other] : [approved] } }));
        const childFile = join(childRoot, "child.txt");
        const workerFile = join(workerRoot, "worker.txt");
        const childEntryPath = join(pluginRoot, "entry.mjs");
        const workerEntryPath = join(pluginRoot, "worker.cjs");
        writeFileSync(childEntryPath, `import fs from "node:fs"; const fd = fs.openSync(${JSON.stringify(childFile)}, "a"); fs.writeSync(fd, "ready\\n"); setInterval(() => fs.writeSync(fd, "tick\\n"), 20);`);
        writeFileSync(workerEntryPath, `
          const fs = require("node:fs");
          const input = require("node:readline").createInterface({ input: process.stdin });
          input.on("line", line => {
            const { id, method, params } = JSON.parse(line);
            if (method === "$/ai.agent-connector.ave/hello") {
              console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocol: params.protocol, version: "1" } }));
            }
          });
          const fd = fs.openSync(${JSON.stringify(workerFile)}, "a");
          fs.writeSync(fd, "ready\\n");
          setInterval(() => fs.writeSync(fd, "tick\\n"), 20);
        `);
        await initializeAsrtSandbox({ allowedDomains: [], strictAllowlist: true });
        setPluginWorkerConfinementRequestedAtBoot(true);
        route = MAC_HOLDER_ROUTE ? provenMacHolderRoute() : await provenLinuxHolderRouteFixture();
        const subject = new RunningSandboxRuntime({
          childEntryPath: pluginChildEntryPath(),
          hostRoot: root,
          manifestPaths: [],
          encryption: unavailableSecretEncryption,
          createHostApi: createNoopHostApiForTests,
        });
        const declaration = { write: [{ kind: "userChosenDirectory" as const, configKey: "workspace", why: "Store project data" }] };
        const chosenPaths: string[] = [];
        const envelope = derivePluginChildEnvelope({
          pluginId: PLUGIN_ID,
          sandbox: declaration,
          pluginRoot,
          pluginDataDir: dataDir,
          configValue: () => childRoot,
          onUserChosenDirectory: (grant) => chosenPaths.push(grant.path),
        });
        const registration = subject.register(chosenPaths[0]!, pluginRoot, dataDir);
        const intent = {
          pluginId: PLUGIN_ID,
          command: process.execPath, args: [childEntryPath], cwd: pluginRoot,
          baseEnv: buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: "1" }), envelope, floorPierces: [],
        };
        const launch = await prepareMxcPluginChildLaunch({ ...intent, pluginDataDir: dataDir });
        child = await spawnMxcPluginChild({
          ...launch,
          assertCurrent: () => { registration.assertCurrent(); launch.assertCurrent(); },
        }, intent);
        worker = await spawnWorker({
          pluginId: PLUGIN_ID,
          workerId: "hold",
          control: "stdio-control-v1",
          command: process.execPath,
          args: [workerEntryPath],
          env: { ELECTRON_RUN_AS_NODE: "1" },
          allowReadPaths: [workerEntryPath, workerRoot],
          allowWritePaths: [workerRoot],
        });
        const workerExited = new Promise<void>((resolve) => worker!.onExit(() => resolve()));
        const childExited = child.waitForExit();
        // Mirror native plugin registration so a genuine cleanup failure settles as quarantine.
        void childExited.catch((error: unknown) => registration.quarantine(String(error)));
        await Promise.all([waitForFile(childFile), waitForFile(workerFile)]);
        subject.attach(async () => {
          child!.link.terminate("approved root withdrawn");
          await childExited;
          registration.dispose();
        }, () => worker!.stop());
        if (retarget) {
          renameSync(chosen, held);
          symlinkSync(other, chosen, "dir");
          const heldFiles = [join(held, "child", "child.txt"), join(held, "worker", "worker.txt")];
          const openSizes = heldFiles.map((path) => readFileSync(path).length);
          await new Promise((resolve) => setTimeout(resolve, 100));
          heldFiles.forEach((path, index) => expect(readFileSync(path).length).toBeGreaterThan(openSizes[index]!));
        }
        writeFileSync(settingsPath, JSON.stringify({ permissions: { additionalDirectories: retarget ? [other] : [] } }));
        expect(registration.assertCurrent).toThrow(/sandbox-grant-outside-ceiling/);
        expect(await subject.retireSandboxGrantsOutsideCeiling()).toEqual([PLUGIN_ID]);
        await Promise.all([childExited, workerExited]);
        expect(subject.failureKind()).toBe("sandbox-grant-outside-ceiling");
        const stoppedFiles = retarget ? [join(held, "child", "child.txt"), join(held, "worker", "worker.txt")] : [childFile, workerFile];
        const afterRetirement = stoppedFiles.map((path) => readFileSync(path, "utf8"));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(stoppedFiles.map((path) => readFileSync(path, "utf8"))).toEqual(afterRetirement);
      },
      60_000,
    );
  }
});
