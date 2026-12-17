import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildBrowserCodeSandboxChild } from "../../../__tests__/support/browser-code-sandbox-bundle.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { repositoryRoot } from "../../../plugins/isolation/__tests__/child-entry-bundle.js";
import { posixExecutableReadRoot } from "../../../shared/posix-executable-read-root.js";
import { CODE_SANDBOX_CHILD_FILE } from "../browser-code-sandbox-protocol.js";

const { runtime, holders } = vi.hoisted(() => ({
  runtime: {
    mainDir: "",
    offlineConfinement: false,
    windowsPlan: undefined as { selectedBackend: string; readiness: string } | undefined,
    windowsRuntimeActive: false,
    homePrivacyVerified: false,
    spawnArgs: [] as string[][],
    spawnOptions: [] as Array<{ windowsHide?: boolean; env?: Record<string, string | undefined> }>,
    holderReadRoots: [] as string[],
    seatbeltCalls: 0,
    linuxCalls: 0,
    mxcCalls: 0,
    mxcInputs: [] as Array<Record<string, unknown>>,
  },
  holders: {
    mockSeatbelt: undefined as ((input: unknown) => Promise<unknown>) | undefined,
    mockLinux: undefined as ((input: unknown) => Promise<unknown>) | undefined,
    mockMxc: undefined as ((input: unknown) => Promise<unknown>) | undefined,
    mockSpawnManaged: undefined as ((command: string, args: readonly string[], options: unknown, tag: unknown) => unknown) | undefined,
  },
}));

vi.mock("../../main-paths.js", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  get mainDir() { return runtime.mainDir; },
}));

vi.mock("../../../permissions/sandbox-capability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../permissions/sandbox-capability.js")>();
  return {
    ...actual,
    getWindowsHolderBackendPlan: () => runtime.windowsPlan as ReturnType<typeof actual.getWindowsHolderBackendPlan>,
  };
});

vi.mock("../../../permissions/os-sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../permissions/os-sandbox.js")>();
  return {
    ...actual,
    isOfflineHolderConfinementActive: () => runtime.offlineConfinement,
    isWindowsBackgroundConfinementRuntimeActive: () => runtime.windowsRuntimeActive,
  };
});

vi.mock("../../../shared/ave-home.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/ave-home.js")>();
  return {
    ...actual,
    isAveHomePrivacyVerifiedAtBoot: () => runtime.homePrivacyVerified,
  };
});

vi.mock("../../managed-child-processes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../managed-child-processes.js")>();
  return {
    ...actual,
    spawnManaged: (command: string, args: readonly string[], options: Parameters<typeof actual.spawnManaged>[2], tag: Parameters<typeof actual.spawnManaged>[3]) => {
      runtime.spawnArgs.push([...args]);
      runtime.spawnOptions.push({
        windowsHide: options?.windowsHide,
        env: options?.env,
      });
      if (holders.mockSpawnManaged) return holders.mockSpawnManaged(command, args, options, tag) as never;
      return actual.spawnManaged(command, args, options, tag);
    },
  };
});

vi.mock("../../../sandbox/wrap-bundled-command.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../sandbox/wrap-bundled-command.js")>();
  return {
    ...actual,
    spawnSeatbeltOfflineHolder: async (input: Parameters<typeof actual.spawnSeatbeltOfflineHolder>[0]) => {
      runtime.seatbeltCalls += 1;
      runtime.spawnArgs.push([...input.args]);
      runtime.holderReadRoots = [...(input.readRoots ?? [])];
      if (holders.mockSeatbelt) return holders.mockSeatbelt(input) as never;
      return actual.spawnSeatbeltOfflineHolder(input);
    },
    spawnLinuxOfflineHolder: async (input: Parameters<typeof actual.spawnLinuxOfflineHolder>[0]) => {
      runtime.linuxCalls += 1;
      runtime.spawnArgs.push([...input.args]);
      runtime.holderReadRoots = [...(input.readRoots ?? [])];
      if (holders.mockLinux) return holders.mockLinux(input) as never;
      return actual.spawnLinuxOfflineHolder(input);
    },
    spawnMxcBundledHolder: async (input: Parameters<typeof actual.spawnMxcBundledHolder>[0]) => {
      runtime.mxcCalls += 1;
      runtime.spawnArgs.push([...input.args]);
      runtime.mxcInputs.push({
        label: input.label,
        command: input.command,
        args: [...input.args],
        cwd: input.cwd,
        baseEnv: { ...input.baseEnv },
        holderEnv: { ...input.holderEnv },
        allowRead: [...input.allowRead],
        ownedReadRoots: [...input.ownedReadRoots],
        allowWrite: [...input.allowWrite],
        egressOwner: { ...input.egressOwner },
        workerTransport: input.workerTransport,
      });
      if (holders.mockMxc) return holders.mockMxc(input) as never;
      return actual.spawnMxcBundledHolder(input);
    },
  };
});

import {
  BrowserCodeHostRefusalError,
  BrowserCodeSandboxProcessError,
  buildCodeSandboxNodeArgs,
  resolveCodeSandboxPosixReadRoots,
  resolveCodeSandboxReadRoots,
  runBrowserCodeInChild,
} from "../browser-code-sandbox-process.js";
import { encodeCodeSandboxFrame } from "../browser-code-sandbox-protocol.js";
import { getManagedChildProcessCount } from "../../managed-child-processes.js";

describe("browser-code-sandbox child process confinement", () => {
  let cacheDir: string;
  let bundleDir: string;

  beforeAll(async () => {
    cacheDir = mkdtempSync(join(tmpdir(), "ave-code-sandbox-proc-"));
    bundleDir = join(cacheDir, "bundle");
    await buildBrowserCodeSandboxChild(bundleDir);
    runtime.mainDir = bundleDir;
  }, 60_000);

  afterEach(() => {
    runtime.mainDir = bundleDir;
    runtime.offlineConfinement = false;
    runtime.windowsPlan = undefined;
    runtime.windowsRuntimeActive = false;
    runtime.homePrivacyVerified = false;
    runtime.spawnArgs = [];
    runtime.spawnOptions = [];
    runtime.holderReadRoots = [];
    runtime.seatbeltCalls = 0;
    runtime.linuxCalls = 0;
    runtime.mxcCalls = 0;
    runtime.mxcInputs = [];
    holders.mockSeatbelt = undefined;
    holders.mockLinux = undefined;
    holders.mockMxc = undefined;
    holders.mockSpawnManaged = undefined;
  });

  afterAll(async () => {
    await cleanupTmpDir(cacheDir);
  });

  it("spawns a separate child process with --disallow-code-generation-from-strings and bundle-only Node --permission when OS confinement is unavailable, and never loads the interpreter in main", async () => {
    runtime.mainDir = bundleDir;
    runtime.offlineConfinement = false;

    const launcherSource = readFileSync(join(repositoryRoot(), "src/main/browser/browser-code-sandbox-process.ts"), "utf8");
    expect(launcherSource).not.toContain("./browser-code-sandbox.js");

    const dispatched: Array<{ method: string; args: Record<string, unknown> }> = [];
    const outcome = await runBrowserCodeInChild({
      code: `
        const snap = await browser.snapshot({ interactive: true });
        print("seen:", snap.body);
        return { tab: snap.header.tabId, ok: snap.ok };
      `,
      dispatch: async (method, args) => {
        dispatched.push({ method, args });
        return {
          ok: true,
          result: { ok: true, isError: false, header: { tabId: "tab-7" }, body: "button Ok", raw: "", hasImage: false },
        };
      },
    });

    expect(outcome.confinement).toBe("process-permission");
    expect(outcome.calls).toBe(1);
    expect(outcome.logs).toEqual(["seen: button Ok"]);
    expect(outcome.value).toEqual({ tab: "tab-7", ok: true });
    expect(dispatched).toEqual([{ method: "snapshot", args: { interactive: true } }]);

    expect(runtime.spawnArgs).toHaveLength(1);
    const args = runtime.spawnArgs[0] ?? [];
    expect(args).toContain("--disallow-code-generation-from-strings");
    expect(args).toContain("--permission");
    expect(args).toContain(`--allow-fs-read=${bundleDir}`);
    expect(args.filter((arg) => arg.startsWith("--allow-fs-write"))).toEqual([]);
    expect(args.filter((arg) => arg.startsWith("--allow-child-process"))).toEqual([]);
    expect(args.filter((arg) => arg.startsWith("--allow-worker"))).toEqual([]);
    expect(args.at(-1)).toBe(join(bundleDir, CODE_SANDBOX_CHILD_FILE));

    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it("blocks host filesystem and dynamic code generation inside the separate child process via --permission and --disallow-code-generation-from-strings", async () => {
    const asarRoots = resolveCodeSandboxReadRoots("/Applications/Ave.app/Contents/Resources/app.asar/dist/src/main/browser-code-sandbox-child.js");
    expect(asarRoots).toEqual([
      "/Applications/Ave.app/Contents/Resources/app.asar/dist/src/main",
      "/Applications/Ave.app/Contents/Resources/app.asar",
    ]);
    expect(buildCodeSandboxNodeArgs(join(bundleDir, CODE_SANDBOX_CHILD_FILE))).toEqual([
      "--disallow-code-generation-from-strings",
      "--max-old-space-size=64",
      "--permission",
      `--allow-fs-read=${bundleDir}`,
      join(bundleDir, CODE_SANDBOX_CHILD_FILE),
    ]);

    runtime.mainDir = bundleDir;
    await expect(runBrowserCodeInChild({
      code: `return process.versions.node;`,
      dispatch: async () => ({ ok: false, error: "unexpected" }),
    })).rejects.toMatchObject({ code: "sandbox-reference-error" });

    // Even if a rogue child script attempts fs.readFileSync or spawnSync, Node --permission inside the child blocks it.
    const { spawnManaged } = await import("../../managed-child-processes.js");
    const probeChild = spawnManaged(process.execPath, [
      ...buildCodeSandboxNodeArgs(join(bundleDir, CODE_SANDBOX_CHILD_FILE)).slice(0, -1),
      "-e",
      "const fs=require('node:fs'); let res=[]; try{fs.readFileSync('/etc/hosts')}catch(e){res.push(e.code)} console.log(res.join(','));",
    ], { env: { ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe"] }, { label: "perm-probe" });
    const out = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      (probeChild.stdout as PassThrough).on("data", (c: Buffer) => chunks.push(c));
      probeChild.once("close", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
    });
    expect(out).toBe("ERR_ACCESS_DENIED");
    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it("terminates the child immediately without returning to try/catch on hostRefused", async () => {
    runtime.mainDir = bundleDir;
    const dispatched: string[] = [];
    await expect(runBrowserCodeInChild({
      code: `
        try {
          await browser.click({ ref: "e1" });
        } catch (err) {
          await browser.click({ ref: "e2" });
          return "bypassed";
        }
        return "after";
      `,
      dispatch: async (method) => {
        dispatched.push(method);
        return { ok: false, error: "User denied action", hostRefused: true };
      },
    })).rejects.toThrow(BrowserCodeHostRefusalError);

    expect(dispatched).toEqual(["click"]);

    // Fire-and-forget browser calls cannot exit cleanly while host calls are still in flight.
    await expect(runBrowserCodeInChild({
      code: `browser.wait({ timeMs: 10 }); return "early";`,
      dispatch: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true, result: { ok: true, isError: false, header: null, body: "", raw: "", hasImage: false } };
      },
    })).rejects.toMatchObject({ code: "sandbox-protocol", message: "Execution ended with pending browser calls" });

    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it("pauses execution budget while awaiting slow host dispatch and enforces timeout on CPU-bound child loops", async () => {
    runtime.mainDir = bundleDir;

    // Dispatch takes 80ms while executionBudgetMs is 40ms -> succeeds because host wait is paused.
    const slowOutcome = await runBrowserCodeInChild({
      code: `const res = await browser.wait({ timeMs: 10 }); return res.ok;`,
      executionBudgetMs: 40,
      dispatch: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true, result: { ok: true, isError: false, header: null, body: "", raw: "", hasImage: false } };
      },
    });
    expect(slowOutcome.value).toBe(true);

    // Expensive string/array work well below maxSteps exhausts executionBudgetMs and terminates child cleanly.
    await expect(runBrowserCodeInChild({
      code: `
        const s = "a".repeat(20000);
        let acc = 0;
        for (let i = 0; i < 4000; i++) {
          acc += s.split("").join("").length;
        }
        return acc;
      `,
      executionBudgetMs: 15,
      dispatch: async () => ({ ok: false, error: "unused" }),
    })).rejects.toMatchObject({ code: "sandbox-timeout" });

    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it("routes through the OS offline holder confinement path when active", async () => {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    runtime.mainDir = bundleDir;
    runtime.offlineConfinement = true;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let releaseResolve!: () => void;
    const completion = new Promise<{ exitCode: number; timedOut: boolean }>((r) => {
      releaseResolve = () => r({ exitCode: 0, timedOut: false });
    });
    stdin.on("data", (chunk: Buffer) => {
      // Echo done frame after receiving run command.
      if (chunk.length > 4) {
        stdout.write(encodeCodeSandboxFrame({ type: "done", value: { confined: true }, logs: [] }));
      }
    });
    const fakeHolder = {
      process: { id: 999, stdin, stdout, stderr, completion, dispose: async () => {} },
      release: async () => { releaseResolve(); },
    };
    if (process.platform === "darwin") holders.mockSeatbelt = async () => fakeHolder;
    else holders.mockLinux = async () => fakeHolder;

    queueMicrotask(() => stdout.write(encodeCodeSandboxFrame({ type: "ready" })));
    const outcome = await runBrowserCodeInChild({
      code: `return { confined: true };`,
      dispatch: async () => ({ ok: false, error: "unused" }),
    });
    expect(outcome.confinement).toBe(process.platform === "darwin" ? "macos-seatbelt" : "linux-container");
    expect(outcome.value).toEqual({ confined: true });
    expect(runtime.spawnArgs[0]).toContain("--disallow-code-generation-from-strings");
    expect(runtime.spawnArgs[0]).toContain("--permission");
    expect(runtime.holderReadRoots).toEqual([posixExecutableReadRoot(process.execPath), bundleDir]);

    // When loaded from a dev checkout (even with a relocated Electron wrapper outside node_modules),
    // POSIX offline readRoots include only its package.json file, never the checkout dir itself.
    const checkoutEntry = join(repositoryRoot(), "dist/src/main", CODE_SANDBOX_CHILD_FILE);
    const devRoots = resolveCodeSandboxPosixReadRoots("/tmp/ave-e2e-bg/Electron.app/Contents/MacOS/Electron", checkoutEntry, "darwin");
    expect(devRoots).toContain("/tmp/ave-e2e-bg/Electron.app/Contents");
    expect(devRoots).toContain(join(repositoryRoot(), "package.json"));
    expect(devRoots).not.toContain(repositoryRoot());
  });

  it("routes Windows execution through the MXC offline holder when MXC, runtime confinement, and home privacy are active", async () => {
    runtime.mainDir = bundleDir;
    runtime.windowsPlan = { selectedBackend: "mxc", readiness: "ready" };
    runtime.windowsRuntimeActive = true;
    runtime.homePrivacyVerified = true;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let releaseResolve!: () => void;
    const completion = new Promise<{ exitCode: number; timedOut: boolean }>((r) => {
      releaseResolve = () => r({ exitCode: 0, timedOut: false });
    });
    stdin.on("data", (chunk: Buffer) => {
      if (chunk.length > 4) {
        stdout.write(encodeCodeSandboxFrame({ type: "done", value: { mxcConfined: true }, logs: [] }));
      }
    });
    holders.mockMxc = async () => ({
      confinement: "windows-mxc",
      process: { id: 999, stdin, stdout, stderr, completion, dispose: async () => {} },
      release: async () => { releaseResolve(); },
    });

    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const originalSystemRoot = process.env.SystemRoot;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    process.env.SystemRoot = "C:\\Windows";
    try {
      queueMicrotask(() => stdout.write(encodeCodeSandboxFrame({ type: "ready" })));
      const outcome = await runBrowserCodeInChild({
        code: `return { mxcConfined: true };`,
        dispatch: async () => ({ ok: false, error: "unused" }),
      });

      expect(runtime.mxcCalls).toBe(1);
      expect(runtime.seatbeltCalls).toBe(0);
      expect(runtime.linuxCalls).toBe(0);
      expect(outcome.confinement).toBe("windows-mxc");
      expect(outcome.value).toEqual({ mxcConfined: true });

      const mxcInput = runtime.mxcInputs[0];
      expect(mxcInput).toMatchObject({
        label: "browser-code-sandbox",
        cwd: "C:\\Windows\\System32",
        allowWrite: [],
        egressOwner: { kind: "worker", role: "worker", pluginId: undefined, instanceId: "browser-code", network: "offline" },
        workerTransport: "stdio-control-v1",
      });
      expect((mxcInput?.baseEnv as Record<string, unknown> | undefined)?.ELECTRON_RUN_AS_NODE).toBe("1");
      const args = (mxcInput?.args as string[] | undefined) ?? [];
      expect(args).toContain("--disallow-code-generation-from-strings");
      expect(args).toContain("--max-old-space-size=64");
      expect(args).toContain("--permission");
      expect(args).toContain(`--allow-fs-read=${bundleDir}`);
      expect(args.filter((arg) => arg.startsWith("--allow-fs-write"))).toEqual([]);
      expect(args.filter((arg) => arg.startsWith("--allow-child-process"))).toEqual([]);
      expect(args.filter((arg) => arg.startsWith("--allow-worker"))).toEqual([]);
    } finally {
      if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
      if (originalSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = originalSystemRoot;
    }
  });

  it("falls back on Windows to a separate process with --disallow-code-generation-from-strings and read-only --permission when MXC preconditions are unmet", async () => {
    runtime.mainDir = bundleDir;
    const scenarios = [
      { windowsPlan: undefined, windowsRuntimeActive: false, homePrivacyVerified: false },
      { windowsPlan: { selectedBackend: "mxc", readiness: "ready" }, windowsRuntimeActive: false, homePrivacyVerified: true },
      { windowsPlan: { selectedBackend: "mxc", readiness: "ready" }, windowsRuntimeActive: true, homePrivacyVerified: false },
    ];

    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      for (const scenario of scenarios) {
        runtime.windowsPlan = scenario.windowsPlan;
        runtime.windowsRuntimeActive = scenario.windowsRuntimeActive;
        runtime.homePrivacyVerified = scenario.homePrivacyVerified;
        runtime.spawnArgs = [];
        runtime.spawnOptions = [];
        runtime.mxcCalls = 0;

        holders.mockSpawnManaged = () => {
          const proc = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid?: number };
          proc.stdin = new PassThrough();
          proc.stdout = new PassThrough();
          proc.stderr = new PassThrough();
          proc.stdin.on("data", (chunk: Buffer) => {
            if (chunk.length > 4) {
              proc.stdout.write(encodeCodeSandboxFrame({ type: "done", value: { winFallback: true }, logs: [] }));
              queueMicrotask(() => proc.emit("close", 0, null));
            }
          });
          queueMicrotask(() => proc.stdout.write(encodeCodeSandboxFrame({ type: "ready" })));
          return proc;
        };

        const outcome = await runBrowserCodeInChild({
          code: `return { winFallback: true };`,
          dispatch: async () => ({ ok: false, error: "unused" }),
        });

        expect(runtime.mxcCalls).toBe(0);
        expect(outcome.confinement).toBe("process-permission");
        expect(outcome.value).toEqual({ winFallback: true });
        expect(runtime.spawnArgs).toHaveLength(1);
        const args = runtime.spawnArgs[0] ?? [];
        expect(args).toContain("--disallow-code-generation-from-strings");
        expect(args).toContain("--max-old-space-size=64");
        expect(args).toContain("--permission");
        expect(args).toContain(`--allow-fs-read=${bundleDir}`);
        expect(args.filter((arg) => arg.startsWith("--allow-fs-write"))).toEqual([]);
        expect(args.filter((arg) => arg.startsWith("--allow-child-process"))).toEqual([]);
        expect(args.filter((arg) => arg.startsWith("--allow-worker"))).toEqual([]);
        expect(runtime.spawnOptions[0]?.windowsHide).toBe(true);
        expect(runtime.spawnOptions[0]?.env?.ELECTRON_RUN_AS_NODE).toBe("1");
      }
    } finally {
      if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    }
  });

  it("fails clearly if the child entry file is missing and never falls back to in-process evaluation", async () => {
    const emptyDir = mkdtempSync(join(cacheDir, "empty-"));
    runtime.mainDir = emptyDir;
    await expect(runBrowserCodeInChild({
      code: `return 1 + 1;`,
      dispatch: async () => ({ ok: false, error: "unused" }),
    })).rejects.toThrow(BrowserCodeSandboxProcessError);

    // Malformed child script triggering protocol error also fails cleanly and reaps child.
    const badDir = mkdtempSync(join(cacheDir, "bad-"));
    writeFileSync(join(badDir, CODE_SANDBOX_CHILD_FILE), "process.exit(2);\n");
    runtime.mainDir = badDir;
    await expect(runBrowserCodeInChild({
      code: `return 1;`,
      dispatch: async () => ({ ok: false, error: "unused" }),
    })).rejects.toThrow(BrowserCodeSandboxProcessError);
    await expect.poll(getManagedChildProcessCount, { timeout: 5_000 }).toBe(0);
  });

  it("ships browser-code-sandbox-child as a root file in the main bundle manifest", async () => {
    const { MAIN_ENTRY_POINTS } = await import("../../../../scripts/lib/main-entry-points.mjs");
    const budget = createRequire(import.meta.url)("../../../../scripts/lib/main-bundle-budget.mjs") as {
      MAIN_BUNDLE_ROOT_FILES: readonly string[]; isSafeMainBundleManifestPath(path: string): boolean;
    };
    expect(budget.MAIN_BUNDLE_ROOT_FILES).toContain(CODE_SANDBOX_CHILD_FILE);
    expect(budget.isSafeMainBundleManifestPath(CODE_SANDBOX_CHILD_FILE)).toBe(true);
    expect(MAIN_ENTRY_POINTS["browser-code-sandbox-child"]).toBe("src/main/browser/browser-code-sandbox-child-main.ts");
  });
});
