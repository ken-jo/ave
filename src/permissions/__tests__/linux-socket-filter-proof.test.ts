import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { registerLinuxWrapperProgramFixtures, withSandboxManagerConfig } from "../../__tests__/support/linux-wrapper-programs.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { getDocumentEngineInstallationState } from "../../main/document-engine-installation.js";
import { initializeAsrtSandbox, isAsrtSandboxActive, isLinuxSocketFilterActive, resetAsrtSandbox } from "../asrt-sandbox.js";

const runtime = vi.hoisted(() => ({ config: undefined as SandboxRuntimeConfig | undefined, identity: vi.fn() }));

vi.mock("@anthropic-ai/sandbox-runtime", () => ({ SandboxManager: withSandboxManagerConfig({
  setParentProxyRouter: () => undefined,
  initialize: async (config: SandboxRuntimeConfig) => { runtime.config = config; },
  updateConfig: (config: SandboxRuntimeConfig) => { runtime.config = config; },
  wrapWithSandboxArgv: async () => ({
    argv: ["/bin/bash", "-c", "/configured/bwrap --new-session --die-with-parent --unshare-pid --ro-bind / / -- /bin/bash -c true"],
    env: process.env,
  }),
  cleanupAfterCommand: () => undefined,
  openInvocationListener: async () => ({ socketPath: "/configured/proxy.sock" }),
  closeInvocationListener: () => undefined,
}) }));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  },
}));
vi.mock("../linux-executable-pin.js", () => ({
  executableIdentity: runtime.identity,
  verifyLinuxExecutable: async () => true,
}));

const HOST_PLATFORM = process.platform;
const HOST_ARCH = process.arch;
let home: string;
registerLinuxWrapperProgramFixtures();

afterEach(async () => {
  try { await resetAsrtSandbox(); }
  finally {
    setProcessPlatform(HOST_PLATFORM);
    Object.defineProperty(process, "arch", { value: HOST_ARCH, configurable: true });
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    runtime.identity.mockReset();
  }
});

it.each(["removed", "replaced", "reconfigured"])("refuses the engine after the boot-proven helper is %s", async (change) => {
  home = mkdtempSync(join(tmpdir(), "ave-linux-filter-proof-"));
  vi.stubEnv("AVE_HOME", home);
  setProcessPlatform("linux");
  Object.defineProperty(process, "arch", { value: "x64", configurable: true });
  runtime.identity.mockReturnValue("boot-helper");
  await initializeAsrtSandbox({ allowedDomains: [] });
  expect(isLinuxSocketFilterActive()).toBe(true);

  if (change === "removed") runtime.identity.mockImplementation(() => { throw new Error("missing helper"); });
  else if (change === "replaced") runtime.identity.mockReturnValue("new-helper");
  else {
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
