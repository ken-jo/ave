import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { EventEmitter } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerLinuxWrapperProgramFixtures, withSandboxManagerConfig } from "../../__tests__/support/linux-wrapper-programs.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { getDocumentEngineInstallationState } from "../../main/document-engine-installation.js";
import { ASRT_LINUX_RUNTIME_PROBE_ERROR_CODE, initializeAsrtSandbox, isAsrtSandboxActive, isLinuxSocketFilterActive, resetAsrtSandbox } from "../asrt-sandbox.js";

const runtime = vi.hoisted(() => ({
  config: undefined as SandboxRuntimeConfig | undefined,
  helper: "",
  afterPathStat: vi.fn(),
  prepareProbe: vi.fn(),
  startProbe: vi.fn(),
}));

vi.mock("@anthropic-ai/sandbox-runtime", () => ({ SandboxManager: withSandboxManagerConfig({
  setParentProxyRouter: () => undefined,
  initialize: async (config: SandboxRuntimeConfig) => { runtime.config = config; },
  updateConfig: (config: SandboxRuntimeConfig) => { runtime.config = config; },
  wrapWithSandboxArgv: async () => {
    runtime.prepareProbe();
    return {
      argv: ["/bin/bash", "-c", "/configured/bwrap --new-session --die-with-parent --unshare-pid --ro-bind / / -- /bin/bash -c true"],
      env: process.env,
    };
  },
  cleanupAfterCommand: () => undefined,
  openInvocationListener: async () => ({ socketPath: "/configured/proxy.sock" }),
  closeInvocationListener: () => undefined,
}) }));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => {
    runtime.startProbe();
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  },
}));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    realpathSync: Object.assign(
      (path: Parameters<typeof fs.realpathSync>[0], options?: Parameters<typeof fs.realpathSync>[1]) =>
        typeof path === "string" && path.endsWith(join("vendor", "seccomp", "x64", "apply-seccomp"))
          ? runtime.helper : fs.realpathSync(path, options),
      { native: fs.realpathSync.native },
    ),
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      const result = fs.statSync(...args);
      if (args[0] === runtime.helper) runtime.afterPathStat();
      return result;
    },
  };
});

const HOST_PLATFORM = process.platform;
const HOST_ARCH = process.arch;
let home: string;
let helperDirectory: string;
registerLinuxWrapperProgramFixtures();

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ave-linux-filter-proof-"));
  helperDirectory = join(home, "helper");
  mkdirSync(helperDirectory);
  runtime.helper = join(helperDirectory, "apply-seccomp");
  const packageJson = createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime/package.json");
  copyFileSync(join(dirname(packageJson), "vendor/seccomp/x64/apply-seccomp"), runtime.helper);
  vi.stubEnv("AVE_HOME", home);
  setProcessPlatform("linux");
  Object.defineProperty(process, "arch", { value: "x64", configurable: true });
});

afterEach(async () => {
  try { await resetAsrtSandbox(); }
  finally {
    setProcessPlatform(HOST_PLATFORM);
    Object.defineProperty(process, "arch", { value: HOST_ARCH, configurable: true });
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    runtime.afterPathStat.mockReset();
    runtime.prepareProbe.mockReset();
    runtime.startProbe.mockReset();
  }
});

it("rejects an unpinned helper even if the path verifier can read a pinned replacement", async () => {
  const pinnedDirectory = join(home, "pinned");
  const unpinnedDirectory = join(home, "unpinned");
  renameSync(helperDirectory, pinnedDirectory);
  mkdirSync(helperDirectory);
  writeFileSync(runtime.helper, "Unpinned helper");

  // Moving the parent leaves the helper's file metadata intact.
  runtime.afterPathStat.mockImplementationOnce(() => {
    renameSync(helperDirectory, unpinnedDirectory);
    renameSync(pinnedDirectory, helperDirectory);
  });
  runtime.startProbe.mockImplementationOnce(() => {
    renameSync(helperDirectory, pinnedDirectory);
    renameSync(unpinnedDirectory, helperDirectory);
  });

  await expect(initializeAsrtSandbox({ allowedDomains: [] })).rejects.toMatchObject({
    code: ASRT_LINUX_RUNTIME_PROBE_ERROR_CODE,
  });
  expect(runtime.startProbe).not.toHaveBeenCalled();
  expect(isLinuxSocketFilterActive()).toBe(false);
});

it("rejects a helper replaced between verification and the probe spawn even if it would be restored", async () => {
  const originalDirectory = join(home, "original");
  runtime.prepareProbe.mockImplementationOnce(() => {
    renameSync(helperDirectory, originalDirectory);
    mkdirSync(helperDirectory);
    copyFileSync(join(originalDirectory, "apply-seccomp"), runtime.helper);
  });
  runtime.startProbe.mockImplementationOnce(() => {
    rmSync(helperDirectory, { recursive: true });
    renameSync(originalDirectory, helperDirectory);
  });

  await expect(initializeAsrtSandbox({ allowedDomains: [] })).rejects.toMatchObject({
    code: ASRT_LINUX_RUNTIME_PROBE_ERROR_CODE,
  });
  expect(runtime.startProbe).not.toHaveBeenCalled();
  expect(isLinuxSocketFilterActive()).toBe(false);
});

it("rejects a changed live wrapper configuration after the probe", async () => {
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  runtime.startProbe.mockImplementationOnce(() => {
    const config = runtime.config;
    if (config === undefined) throw new Error("Sandbox configuration was not initialized");
    SandboxManager.updateConfig({ ...config, seccomp: { applyPath: "/missing/apply-seccomp" } });
  });

  await expect(initializeAsrtSandbox({ allowedDomains: [] })).rejects.toMatchObject({
    code: ASRT_LINUX_RUNTIME_PROBE_ERROR_CODE,
  });
  expect(runtime.startProbe).toHaveBeenCalledOnce();
  expect(isLinuxSocketFilterActive()).toBe(false);
});

it.each(["removed", "replaced", "reconfigured"])("refuses the engine after the boot-proven helper is %s", async (change) => {
  await initializeAsrtSandbox({ allowedDomains: [] });
  expect(isLinuxSocketFilterActive()).toBe(true);

  if (change === "removed") rmSync(runtime.helper);
  else if (change === "replaced") {
    renameSync(runtime.helper, join(home, "original-helper"));
    writeFileSync(runtime.helper, "Replacement helper");
  } else {
    const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
    const config = runtime.config;
    if (config === undefined) throw new Error("Sandbox configuration was not initialized");
    SandboxManager.updateConfig({ ...config, seccomp: { applyPath: "/missing/apply-seccomp" } });
  }

  expect(isAsrtSandboxActive()).toBe(true);
  expect(await getDocumentEngineInstallationState()).toMatchObject({
    phase: "unsupported", error: "linux-socket-filter-unavailable",
  });
});
