// Shell and plugin-worker settings have separate gates over one runtime; activating either must never confine the other scope.
// Simulated Linux here is Linux before its holder route, the one POSIX place an extension still met the wrap these
// cases pin; with the route on a Linux extension is a holder (mxc-linux-holder-boundary.native, adversarial-escapes),
// which the invariant case below switches on.
const linuxRoute = vi.hoisted(() => ({ on: false }));
vi.mock("../../shared/container-platform.js", async (original) => {
  const actual = await original<typeof import("../../shared/container-platform.js")>();
  return { ...actual, isContainerHolderRouteEnabled: (platform: NodeJS.Platform) =>
    platform === "linux" ? linuxRoute.on && actual.isContainerHolderRouteEnabled(platform) : actual.isContainerHolderRouteEnabled(platform) };
});
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerLinuxWrapperProgramFixtures } from "../../__tests__/support/linux-wrapper-programs.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { ConversationShellRouteStore } from "../conversation-shell-route-store.js";
import { setProvenLinuxHolderRoute, type ProvenLinuxHolderRoute } from "../linux-holder-route.js";

import {
  initializeAsrtSandbox,
  isAsrtSandboxActive,
  isOfflineHolderConfinementActive,
  isOfflineProcessConfinementActive,
  isPluginWorkerConfinementActive,
  isShellSandboxActive,
  resetAsrtSandbox,
} from "../asrt-sandbox.js";
import {
  __resetSandboxRequestedAtBootForTest,
  setPluginWorkerConfinementRequestedAtBoot,
  setShellSandboxRequestedAtBoot,
} from "../sandbox-capability.js";

const ORIGINAL_PLATFORM = process.platform;
const LINUX_ONLINE_ROUTE: ProvenLinuxHolderRoute = {
  programs: { launcher: "/test/launcher", helper: "/test/filter", env: {}, validate() {} },
  helperSha256: "test-filter-pin", captureFolder: "/test/capture", bwrap: { path: "/test/bwrap", identity: "test-bwrap" },
};
const CONFIGURED_LINUX_BWRAP_COMMAND =
  "/configured/asrt/bwrap --new-session --die-with-parent --unshare-pid --unshare-user --cap-drop ALL --ro-bind / / --proc /proc -- /bin/bash -c true";
const probeMocks = vi.hoisted(() => ({
  wrapWithSandboxArgv: vi.fn(),
  spawn: vi.fn(),
}));

// Gate state only: these tests do not claim OS confinement.
vi.mock("@anthropic-ai/sandbox-runtime", async () => {
  const { withSandboxManagerConfig } = await import("../../__tests__/support/linux-wrapper-programs.js");
  return { SandboxManager: withSandboxManagerConfig({
    setParentProxyRouter: () => undefined,
    wrapWithSandboxArgv: probeMocks.wrapWithSandboxArgv,
    // The runtime probe runs through an attributed egress listener, as shells do.
    openInvocationListener: async () => undefined,
    closeInvocationListener: () => undefined,
    cleanupAfterCommand: () => undefined,
  }) };
});

vi.mock("node:child_process", () => ({ spawn: probeMocks.spawn }));

afterEach(async () => {
  try {
    if (isAsrtSandboxActive()) await resetAsrtSandbox();
  } finally {
    _resetAveHomePrivacyForTest();
    setProvenLinuxHolderRoute(undefined);
    __resetSandboxRequestedAtBootForTest();
    setProcessPlatform(ORIGINAL_PLATFORM);
    vi.clearAllMocks();
  }
});

describe("scoped sandbox gates", () => {
  registerLinuxWrapperProgramFixtures();
  beforeEach(() => {
    setProcessPlatform("linux");
    probeMocks.wrapWithSandboxArgv.mockResolvedValue({
      argv: ["/bin/bash", "-c", CONFIGURED_LINUX_BWRAP_COMMAND],
      env: {},
    });
    probeMocks.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) });
      // Match the asynchronous close after the adapter registers its listeners.
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    });
  });

  it.each([
    { shell: false, workers: false },
    { shell: true, workers: false },
    { shell: false, workers: true },
    { shell: true, workers: true },
  ])("with ASRT active, shell=$shell workers=$workers gates only the requested scopes", async ({ shell, workers }) => {
    setShellSandboxRequestedAtBoot(shell);
    setPluginWorkerConfinementRequestedAtBoot(workers);
    await initializeAsrtSandbox({ allowedDomains: [], strictAllowlist: true });

    expect(isAsrtSandboxActive()).toBe(true);
    expect(isShellSandboxActive()).toBe(shell);
    expect(isPluginWorkerConfinementActive()).toBe(workers);
    expect(probeMocks.wrapWithSandboxArgv).toHaveBeenCalledExactlyOnceWith(
      "true", "/bin/bash", undefined, expect.any(AbortSignal), process.cwd(),
      { commandId: expect.any(String), denyUnixSockets: true },
    );
    expect(probeMocks.spawn).toHaveBeenCalledExactlyOnceWith(
      "/bin/bash", ["-c", CONFIGURED_LINUX_BWRAP_COMMAND], expect.objectContaining({ shell: false }),
    );
  });

  it.each([true, false])("with the Linux holder route on and ASRT active, workers=%s never confines an extension on the wrap", async (workers) => {
    linuxRoute.on = true;
    try {
      setShellSandboxRequestedAtBoot(true);
      setPluginWorkerConfinementRequestedAtBoot(workers);
      await initializeAsrtSandbox({ allowedDomains: [], strictAllowlist: true });
      expect(isAsrtSandboxActive()).toBe(true);
      expect(isPluginWorkerConfinementActive()).toBe(false);
      expect(isOfflineProcessConfinementActive()).toBe(false);
    } finally {
      linuxRoute.on = false;
    }
  });

  it("requires the live runtime, offline proof and home privacy for Linux inference independently of the conversation route", async () => {
    linuxRoute.on = true;
    const conversation = new ConversationShellRouteStore();
    try {
      setProvenLinuxHolderRoute({ ...LINUX_ONLINE_ROUTE, offlineProven: true });
      expect(isOfflineHolderConfinementActive()).toBe(false);
      await initializeAsrtSandbox({ allowedDomains: [], strictAllowlist: true });
      expect(isOfflineHolderConfinementActive()).toBe(true);
      conversation.set("session", "host");
      expect(conversation.get("session")).toBe("host");
      expect(isOfflineHolderConfinementActive()).toBe(true);
      setProvenLinuxHolderRoute(LINUX_ONLINE_ROUTE);
      expect(isOfflineHolderConfinementActive()).toBe(false);
      setProvenLinuxHolderRoute({ ...LINUX_ONLINE_ROUTE, offlineProven: true });
      setAveHomePrivacyAtBoot({ enforcement: "none", home: "/test/home", category: "boundary-link", reason: "test boundary refusal" });
      expect(isOfflineHolderConfinementActive()).toBe(false);
    } finally {
      linuxRoute.on = false;
    }
  });

  it("neither scope is active while ASRT is not initialized, whatever was requested", () => {
    setShellSandboxRequestedAtBoot(true);
    setPluginWorkerConfinementRequestedAtBoot(true);

    expect(isAsrtSandboxActive()).toBe(false);
    expect(isShellSandboxActive()).toBe(false);
    expect(isPluginWorkerConfinementActive()).toBe(false);
  });
});

describe("each spawn path reads only its own scope's gate", () => {
  const srcRoot = join(__dirname, "..", "..");
  const source = (relative: string): string => readFileSync(join(srcRoot, relative), "utf8");

  // Extension processes: plugin workers, plugin children, plugin hooks, MCP stdio servers, and the surfaces that tell the user whether hooks run confined.
  const workerPaths = [
    "permissions/worker-spawn.ts",
    "permissions/confined-child.ts",
    "plugins/isolation/out-of-process-plugin.ts",
    "mcp/mcp-client.ts",
    "hooks/script-hook-runner.ts",
    "ipc/domains/plugin-studio.ts",
    "marketplace/app/service.ts",
  ];
  // Host shells outside the execution plan (the plan itself reads `detectShellSandboxCapability`).
  const shellPaths = ["main/terminal/pty-manager.ts"];

  it.each(workerPaths)("%s gates on plugin-worker confinement, never the raw or shell gate", (file) => {
    const text = source(file);
    expect(text).toMatch(/\bisPluginWorkerConfinementActive\(\)/);
    expect(text).not.toMatch(/\bisAsrtSandboxActive\b/);
    expect(text).not.toMatch(/\bisShellSandboxActive\b/);
  });

  it("hooks/script-hook-runner.ts takes a user hook's sandbox from the host-shell plan", () => {
    // A user hook runs the user's own command: its scope is the host shell, read through the plan it was admitted under (or the live plan), while a bundled hook keeps the worker gate checked above.
    const text = source("hooks/script-hook-runner.ts");
    expect(text).toMatch(/confinement\s*\?\s*isPluginWorkerConfinementActive\(\)\s*:\s*\(admittedPlan \?\? getHostShellExecutionPlan\("default", "hook"\)\)\.mode === "asrt"/);
  });

  it.each(shellPaths)("%s gates on the shell sandbox, never the raw or worker gate", (file) => {
    const text = source(file);
    expect(text).toMatch(/\bisShellSandboxActive\(\)/);
    expect(text).not.toMatch(/\bisAsrtSandboxActive\b/);
    expect(text).not.toMatch(/\bisPluginWorkerConfinementActive\b/);
  });

  it("no source outside the ASRT runtime and its boot steps reads the raw gate", () => {
    // The inverse of the allow-lists above: a NEW spawn path that reaches for the raw state would confine (or not) by the wrong scope.
    const allowed = new Set([
      "permissions/asrt-sandbox.ts",
      "boot/steps/marketplace-setup.ts",
      "boot/steps/sandbox-init.ts",
    ]);
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__") walk(full);
          continue;
        }
        if (!/\.(ts|tsx|mts)$/.test(entry.name)) continue;
        const rel = relative(srcRoot, full).split(sep).join("/");
        if (allowed.has(rel)) continue;
        const code = readFileSync(full, "utf8").split("\n").filter((line) => {
          const trimmed = line.trim();
          return !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/*");
        });
        if (code.some((line) => /\bisAsrtSandboxActive\b/.test(line))) offenders.push(rel);
      }
    };
    walk(srcRoot);
    expect(offenders).toEqual([]);
  });

  it("the host-shell plan reads the shell-scoped capability and the shell seal", () => {
    const text = source("permissions/sandbox-capability.ts");
    const plan = text.slice(text.indexOf("export function getHostShellExecutionPlan"));
    const body = plan.slice(0, plan.indexOf("\n}\n"));
    expect(body).toContain("requestedSandbox: isShellSandboxRequestedAtBoot()");
    // The shell plan takes its own published container proof. A macOS or Linux hook, once its holder route is on, takes
    // the container only with its holder proof (the macOS capability, the Linux canary), never the wrap.
    expect(body).toContain("activeCapability: mxc ?? detectShellSandboxCapability()");
    expect(body).toContain('const holderHook = posix && consumer === "hook" && isContainerHolderRouteEnabled(process.platform);');
    expect(body).toContain('const holderReady = darwin ? _macHolderCapability?.state === "ready" : _linuxHolderSupport?.state === "available";');
    expect(body).toContain('const shellContainer = posix && consumer === "hook" && !holderHook ? undefined : detectMxcShellCapability();');
    expect(body).toContain("const mxc = holderHook && !holderReady ? undefined : shellContainer;");
    expect(body).toContain('shellSubstrate: mxc !== undefined ? "mxc" : selectsPosixContainer ? "none" : "asrt"');
  });

  // A Windows or macOS holder's release must run its egress release and identity cleanup in the same turn as before the
  // Linux arm existed: an optional-chained `await` on an absent Linux staging would yield one microtask first. The
  // release order is observable only through a real holder spawn, so the guard on the one Linux-only step is pinned.
  it("the holder release awaits the Linux staging only when there is one, before the egress release", () => {
    const text = source("permissions/confined-child.ts");
    expect(text).not.toContain("await linuxStaging?.");
    const release = text.slice(text.indexOf("await lease?.close();"));
    expect(release.startsWith("await lease?.close();\n      // Guarded, not optional-chained")).toBe(true);
    const staged = release.indexOf("if (linuxStaging) await linuxStaging.remove();");
    const egress = release.indexOf("egress.release();");
    expect(staged).toBeGreaterThan(0);
    expect(egress).toBeGreaterThan(staged);
    expect(release.slice(staged, egress).match(/\bawait\b/gu)).toHaveLength(1);
  });
});
