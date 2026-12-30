/** Stub boot dependencies to isolate --serve behavior when the optional observer fails. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTailnetObserverRuntimeState } from "../main/tailnet-surface-server.js";
import { TAILNET_OBSERVER_PORT_BLOCKED } from "../shared/tailnet-observer-config.js";
import { cleanupTmpDir } from "./support/tmp-dir-teardown.js";

const startTailnetSurface = vi.fn<() => Promise<unknown>>();
const startLocalApi = vi.fn(async () => ({ port: 47_001 }));
const turn = vi.hoisted(() => ({ controller: new AbortController() }));

vi.mock("../boot/node-host-runtime.js", () => ({ createNodeBootHost: vi.fn(async () => ({})) }));
vi.mock("../boot/dev-flags.js", () => ({ getIsPackaged: () => false, isPackagedElectronProcess: () => false }));
vi.mock("../main/main-paths.js", () => ({ projectRoot: "/project" }));
vi.mock("../main/ensure-workspace-cwd.js", () => ({ ensureWorkspaceCwd: vi.fn() }));
vi.mock("../main/tailnet-surface-server.js", () => ({ getTailnetObserverRuntimeState: vi.fn() }));
vi.mock("../main/project-root-authorization.js", () => ({ isAuthorizedWorkspaceProjectRoot: vi.fn(() => true) }));
vi.mock("../main/host-instance-lock.js", () => ({ acquireHostInstanceLock: vi.fn(async () => undefined) }));
vi.mock("../main/host-runtime-probe.js", () => ({ probeHostRuntimeResources: vi.fn() }));
vi.mock("../main/managed-child-processes.js", () => ({ sealManagedChildProcessAdmission: vi.fn() }));
vi.mock("../main/app-state.js", () => ({ setAppShutdownStarted: vi.fn(), setServices: vi.fn() }));
vi.mock("../main/app-shutdown.js", () => ({
  runAppShutdownCleanup: vi.fn(async () => "completed"),
  runIncompleteBootShutdown: vi.fn(async () => "completed"),
  runShutdownHooks: vi.fn(),
}));
vi.mock("../workload/runtime.js", () => ({
  initializeWorkloadBroker: vi.fn(),
  isActiveWorkloadBrokerCwd: vi.fn(() => false),
}));
vi.mock("../boot.js", () => ({
  bootstrap: vi.fn(async () => ({ conversationLoop: { abortCurrentTurn: vi.fn((reason?: Error) => { turn.controller.abort(reason); }) } })),
}));
vi.mock("../main/start-core.js", () => ({
  startCore: vi.fn(() => ({
    conversationSurfaceRuntime: { sharedProjection: { stop: vi.fn() } },
    startLocalApi,
    startTailnetSurface,
  })),
}));

const originalArgv = process.argv;
const originalLocalApi = process.env.AVE_LOCAL_API;
let stdout: string[] = [];
let stderr: string[] = [];

beforeEach(() => {
  process.argv = ["node", "headless", "--serve", "--user-data-dir=/tmp/ave-headless-serve-test"];
  stdout = [];
  stderr = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr.push(String(chunk)); return true; });
});

afterEach(() => {
  process.argv = originalArgv;
  if (originalLocalApi === undefined) delete process.env.AVE_LOCAL_API;
  else process.env.AVE_LOCAL_API = originalLocalApi;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  startTailnetSurface.mockReset();
});

it("aborts the current turn's tool invocations as host shutdown on a signal", async () => {
  turn.controller = new AbortController();
  const { admitToolInvocation } = await import("../tools/invocation-ledger.js");
  const { isHostExitAbort } = await import("../shared/host-exit-abort.js");
  const admission = admitToolInvocation("bash", turn.controller.signal);
  try {
    expect(await serveUntilReady()).toBe(0);
    expect(isHostExitAbort(admission.signal.reason)).toBe(true);
  } finally {
    admission.settle();
  }
});

async function serveUntilReady(): Promise<number> {
  const { main } = await import("../headless-host.js");
  const exit = main();
  await vi.waitFor(() => expect(stdout.join("")).toContain("server-ready"));
  process.emit("SIGTERM");
  return await exit;
}

describe("headless --serve", () => {
  it.runIf(process.platform === "win32")("registers the node host resources before Windows path protection", async () => {
    const { main } = await import("../headless-host.js");
    const { createNodeBootHost } = await import("../boot/node-host-runtime.js");
    const { ensureWorkspaceCwd } = await import("../main/ensure-workspace-cwd.js");
    const { getConfiguredHostResources } = await import("../main/host-resources.js");
    const { resolveWindowsPathKindHelper, windowsPathKindHelperIn } = await import("../main/windows-paths/path-kind-launcher.js");
    const resourcePath = mkdtempSync(join(tmpdir(), "headless-host-resources-"));
    const binary = windowsPathKindHelperIn(resourcePath);
    const stop = new Error("path-classifier-resolved");
    let resourcesAtWorkspaceSetup: ReturnType<typeof getConfiguredHostResources>;
    try {
      mkdirSync(dirname(binary), { recursive: true });
      writeFileSync(binary, "");
      vi.stubEnv("AVE_RESOURCES_DIR", resourcePath);
      vi.mocked(ensureWorkspaceCwd).mockImplementationOnce(() => {
        resourcesAtWorkspaceSetup = getConfiguredHostResources();
        return resourcePath;
      });
      vi.mocked(createNodeBootHost).mockImplementationOnce(async (options) => {
        expect(resolveWindowsPathKindHelper()).toBe(binary);
        expect(options).toMatchObject({ resourcePath, isPackaged: false });
        throw stop;
      });

      await expect(main()).rejects.toBe(stop);
      expect(resourcesAtWorkspaceSetup).toEqual({ resourcePath, isPackaged: false });
    } finally {
      vi.unstubAllEnvs();
      await cleanupTmpDir(resourcePath);
    }
  });

  it("makes its first AVE_HOME write through ensureWorkspaceCwd, before the host-instance lock and bootstrap", async () => {
    // ensureWorkspaceCwd only creates a missing home (create-only helper); repair runs in bootstrap() under the lock.
    startTailnetSurface.mockResolvedValue({ ok: true, enabled: false });
    const { ensureWorkspaceCwd } = await import("../main/ensure-workspace-cwd.js");
    const { acquireHostInstanceLock } = await import("../main/host-instance-lock.js");
    const { bootstrap } = await import("../boot.js");
    await serveUntilReady();
    const first = vi.mocked(ensureWorkspaceCwd).mock.invocationCallOrder[0]!;
    expect(first).toBeLessThan(vi.mocked(acquireHostInstanceLock).mock.invocationCallOrder[0]!);
    expect(first).toBeLessThan(vi.mocked(bootstrap).mock.invocationCallOrder[0]!);
  });

  it("keeps serving the local API when the Tailnet surface fails to start", async () => {
    startTailnetSurface.mockRejectedValue(new Error("tailnet-observer-config-unreadable: /Users/example/.ave/tailnet.json"));

    const code = await serveUntilReady();

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join("").trim())).toMatchObject({ type: "server-ready", port: 47_001 });
    expect(stderr.join("")).toBe("headless: tailnet surface failed to start; serving the local API without it\n");
    // Start errors may contain configuration paths; report a fixed line.
    expect(stderr.join("")).not.toContain("/Users/");
  });

  it("prints the blocked observer port and keeps serving the local API", async () => {
    const port = 46_173;
    vi.mocked(getTailnetObserverRuntimeState).mockReturnValueOnce({
      listeningPort: null,
      activeConfig: null,
      lastStartError: TAILNET_OBSERVER_PORT_BLOCKED,
      portBlock: { code: "EADDRINUSE", port, hint: null },
    });
    startTailnetSurface.mockRejectedValue(new Error(TAILNET_OBSERVER_PORT_BLOCKED));

    expect(await serveUntilReady()).toBe(0);
    expect(stdout.join("")).toContain("server-ready");
    expect(stderr.join("")).toBe(
      "headless: tailnet observer port 46173 is blocked or in use; set AVE_TAILNET_OBSERVER_PORT\n",
    );
  });

  it("serves silently when the Tailnet surface starts or stays off", async () => {
    startTailnetSurface.mockResolvedValue(null);

    const code = await serveUntilReady();

    expect(code).toBe(0);
    expect(stdout.join("")).toContain("server-ready");
    expect(stderr).toEqual([]);
  });

  it("holds a repeated signal while shutdown cleanup runs, and releases the signals once it ends", async () => {
    startTailnetSurface.mockResolvedValue(null);
    const { runAppShutdownCleanup } = await import("../main/app-shutdown.js");
    let finishCleanup!: () => void;
    vi.mocked(runAppShutdownCleanup).mockImplementationOnce(() => new Promise((resolve) => { finishCleanup = () => resolve("completed"); }));
    const baseline = { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
    const { main } = await import("../headless-host.js");
    const exit = main();
    await vi.waitFor(() => expect(stdout.join("")).toContain("server-ready"));
    process.emit("SIGTERM");
    await vi.waitFor(() => expect(runAppShutdownCleanup).toHaveBeenCalled());
    // A second Ctrl+C during the drain finds a listener, so it cannot end the process before the runtime is released.
    expect(process.listenerCount("SIGINT")).toBe(baseline.int + 1);
    expect(process.listenerCount("SIGTERM")).toBe(baseline.term + 1);
    process.emit("SIGINT");
    expect(stderr.join("")).toContain("headless: shutdown already in progress\n");
    finishCleanup();
    expect(await exit).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(baseline.int);
    expect(process.listenerCount("SIGTERM")).toBe(baseline.term);
  });
});
