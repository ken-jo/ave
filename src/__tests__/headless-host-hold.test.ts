/** The real process entry in a plain Node process, over a start that awaits something which does not hold Node's loop. */
import { execFile } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildMainBoundaryBundle, childBundleDir, repositoryRoot } from "../plugins/isolation/__tests__/child-entry-bundle.js";

const outdir = childBundleDir("headless-host-hold");

// The services around the entry. Signals are emitted inside the process; none is sent to it.
const STUBS: Record<string, string> = {
  "boot.js": `
    import { Worker } from "node:worker_threads";
    const late = (ms) => {
      const state = new Int32Array(new SharedArrayBuffer(4));
      new Worker("const { workerData: s } = require('node:worker_threads'); setTimeout(() => { Atomics.store(s, 0, 1); Atomics.notify(s, 0); }, " + ms + ")",
        { eval: true, workerData: state }).unref();
      return Atomics.waitAsync(state, 0, 0, 10_000).value;
    };
    const ends = { limit: () => new Promise((_, reject) => { const limit = AbortSignal.timeout(300); limit.onabort = () => reject(limit.reason); }),
      exit: () => process.exit(0), stop: () => { process.emit("SIGTERM"); return new Promise(() => {}); } };
    export async function bootstrap() {
      await late(400);
      await ends[process.env.HOLD_TEST_END]?.();
      return { conversationLoop: { abortCurrentTurn() {}, permissionManager: {} }, approvalGate: { isHeadlessExec: true } };
    }`,
  "main/start-core.js": `export const startCore = () => ({
    conversationSurfaceRuntime: { sharedProjection: { stop() {} } },
    startLocalApi: async () => ({ port: 1 }),
    startTailnetSurface: async () => { setTimeout(() => process.emit("SIGTERM"), 100); },
  });`,
  "main/app-shutdown.js": `export const runShutdownHooks = () => {}; export const runAppShutdownCleanup = async () => "completed"; export const runIncompleteBootShutdown = async () => "completed";`,
  "boot/node-host-runtime.js": "export const createNodeBootHost = async () => ({});",
  "main/main-paths.js": `export const projectRoot = "/project";`,
  "main/ensure-workspace-cwd.js": "export const ensureWorkspaceCwd = () => {};",
  "main/host-instance-lock.js": "export const acquireHostInstanceLock = async () => {};",
  "main/host-runtime-probe.js": "export const probeHostRuntimeResources = () => ({});",
  "main/tailnet-surface-server.js": "export const getTailnetObserverRuntimeState = () => ({});",
  "main/project-root-authorization.js": "export const isAuthorizedWorkspaceProjectRoot = () => true;",
  "main/managed-child-processes.js": "export const sealManagedChildProcessAdmission = () => {};",
  "main/app-state.js": "export const setAppShutdownStarted = () => {}; export const setServices = () => {};",
};

const stubs: Plugin = {
  name: "headless-host-stubs",
  setup(build) {
    build.onResolve({ filter: /^\.\.?\// }, ({ importer, path }) => {
      if (!/[\\/]src[\\/](?:headless-host|main[\\/]run-core-exec)\.ts$/.test(importer)) return undefined;
      const name = Object.keys(STUBS).find((stub) => path.endsWith(`/${stub}`) || (importer.endsWith("run-core-exec.ts") && path === `./${stub.replace("main/", "")}`));
      return name === undefined ? undefined : { path: name, namespace: "stub" };
    });
    build.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: STUBS[path], loader: "js" }));
  },
};

function run(flag: string, end = ""): Promise<{ code: unknown; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [join(outdir, "entry.mjs"), flag, `--user-data-dir=${join(outdir, "user-data")}`],
      { env: { ...process.env, NODE_OPTIONS: "", HOLD_TEST_END: end }, timeout: 20_000, windowsHide: true },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    child.stdin?.end();
  });
}

describe("the headless process while its start is open", () => {
  beforeAll(async () => {
    await buildMainBoundaryBundle({ entryPoints: { host: join(repositoryRoot(), "src/headless-host.ts") }, outdir, splitting: false, plugins: [stubs] });
    writeFileSync(join(outdir, "entry.mjs"), 'import { runHeadlessHost } from "./host.mjs";\nrunHeadlessHost();\n');
  }, 60_000);
  afterAll(() => { rmSync(outdir, { recursive: true, force: true }); });

  it("serves after a worker the start waits for answers late", async () => {
    const result = await run("--serve");
    expect(result.stdout).toContain('{"type":"server-ready"');
    expect(result.code).toBe(0);
  });

  it("keeps the exit code of an empty prompt after a late worker, and ends", async () => {
    expect(await run("--exec")).toMatchObject({ code: 64, stderr: "exec: --exec read an empty prompt\n" });
  });

  it("names the reason when the start fails by its own time limit", async () => {
    expect(await run("--serve", "limit")).toMatchObject({ code: 1, stderr: "headless: The operation was aborted due to timeout\n" });
  });

  it("ends on a stop signal during the start", async () => {
    expect(await run("--serve", "stop")).toMatchObject({ code: 1, stdout: "", stderr: "headless: host-bootstrap-interrupted\n" });
  });

  it("never reports success for a process that ends before the host has finished", async () => {
    expect(await run("--exec", "exit")).toMatchObject({ code: 1, stderr: "headless: the process ended before the host had finished\n" });
  });
});
