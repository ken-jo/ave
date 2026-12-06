vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

// Force the platform to test partial-confinement logic; live installation, elevation and network enforcement require native verification.
import { resolve } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

import {
  sandboxRelaxesCategory,
  isWeakSandbox,
  type SandboxCapability,
} from "../sandbox-capability.js";
import { sandboxConfinementForPlatform } from "../../shared/sandbox-capability-info.js";
import { buildSandboxedChildEnv } from "../../tools/safe-env.js";
import { buildSandboxConfig } from "../asrt-sandbox.js";
import { rankWindowsFsAccess } from "../windows-fs-policy.js";
import { setProcessPlatform as forcePlatform } from "../../__tests__/test-helpers.js";

const ORIGINAL_PLATFORM = process.platform;

afterEach(() => {
  Object.defineProperty(process, "platform", {
    value: ORIGINAL_PLATFORM,
    configurable: true,
  });
  vi.unstubAllEnvs();
});
describe("Windows filesystem access ordering", () => {

  // ASRT 0.0.80 ranks the Windows lists in JavaScript before srt-win sees them: a write grant at or beneath a denyWrite is handed over as a read grant, and a grant at or beneath a credential file entry is dropped. The srt-win drift guard (NSIS smoke test) pins only the Rust side, so this pins the JS side: a change in either rank fails here instead of silently changing what a Windows workspace or plugin root under a write deny can do.
  it("rankWindowsFsAccess keeps denyWrite over allowWrite and credentials over every grant", () => {
    const ranked = rankWindowsFsAccess({
      allowRead: ["C:/read-denied/inside"],
      allowWrite: ["C:/write-denied/sub", "C:/free", "C:/credential/inside"],
      denyRead: ["C:/read-denied"],
      denyWrite: ["C:/write-denied"],
      credentialDeny: ["C:/credential"],
    });
    expect(ranked.grantWrite).toEqual(["C:/free"]);
    expect(ranked.grantRead).toEqual(["C:/read-denied/inside", "C:/write-denied/sub"]);
    expect(ranked.denyWrite).toEqual(["C:/write-denied"]);
    expect(ranked.denyRead).toEqual(expect.arrayContaining(["C:/read-denied", "C:/credential"]));
    expect([...ranked.grantRead, ...ranked.grantWrite]).not.toContain("C:/credential/inside");
  });
});

describe("windows sandbox — buildSandboxConfig emits the windows section on win32", () => {
  it("emits windows.proxyPortRange (default range) without legacy groupName on win32", () => {
    forcePlatform("win32");
    const config = buildSandboxConfig({ allowedDomains: [], strictAllowlist: true });
    expect(config.windows).toBeDefined();
    expect(config.windows?.proxyPortRange).toEqual([60080, 60089]);
    expect((config.windows as Record<string, unknown>).groupName).toBeUndefined();
    // ASRT 0.0.67: srt-win path is REQUIRED (no implicit vendored resolution). buildSandboxConfig must emit it from the SoT so SandboxManager.initialize can spawn the backend instead of throwing at runtime.
  });

  it("honors a trusted non-default proxyPortRange on win32 (enterprise install)", () => {
    forcePlatform("win32");
    const config = buildSandboxConfig({
      allowedDomains: [],
      windows: { proxyPortRange: [61000, 61009] },
    });
    expect(config.windows?.proxyPortRange).toEqual([61000, 61009]);
  });

  it("does NOT emit a windows section off win32 (mac/linux config shape unchanged)", () => {
    for (const platform of ["darwin", "linux"] as const) {
      forcePlatform(platform);
      const config = buildSandboxConfig({ allowedDomains: [], strictAllowlist: true });
      expect(config.windows).toBeUndefined();
    }
  });
});

describe("windows sandbox — capability is fs+network partial confinement", () => {
  it("sandboxConfinementForPlatform(win32, partial) confines fs+network but not process", () => {
    expect(sandboxConfinementForPlatform("win32", "partial")).toEqual({
      filesystem: true,
      process: false,
      network: true,
    });
  });

  it("mac/linux full confines are unchanged (regression guard)", () => {
    expect(sandboxConfinementForPlatform("darwin", "full")).toEqual({
      filesystem: true,
      process: true,
      network: true,
    });
    expect(sandboxConfinementForPlatform("linux", "full")).toEqual({
      filesystem: true,
      process: true,
      network: true,
    });
  });

  it("the published win32 capability declares process confinement false", () => {
    // The shape boot.ts publishes on win32 (partial ASRT).
    const winCap: SandboxCapability = {
      kind: "asrt",
      confidence: "verified",
      platform: "win32",
      reason: "ASRT (srt-win) active — filesystem + network contained, process isolation unavailable",
      confines: sandboxConfinementForPlatform("win32", "partial"),
    };
    expect(winCap.confines?.filesystem).toBe(true);
    expect(winCap.confines?.network).toBe(true);
    expect(winCap.confines?.process).toBe(false);
    // Still a verified, non-none ASRT capability → not "weak" by the binary gate; the per-category gate is what makes it partial.
    expect(isWeakSandbox(winCap)).toBe(false);
  });
});

describe("windows sandbox — PR1 sandboxRelaxesCategory now LIVE for win32", () => {
  const winCap = (): SandboxCapability => ({
    kind: "asrt",
    confidence: "verified",
    platform: "win32",
    reason: "ASRT (srt-win) active — filesystem + network contained, process isolation unavailable",
    confines: sandboxConfinementForPlatform("win32", "partial"),
  });

  it("RELAXES network and filesystem-bearing categories covered by Windows ASRT", () => {
    expect(sandboxRelaxesCategory(winCap(), "network")).toBe(true);
    for (const category of ["write", "read", "meta"] as const) {
      expect(sandboxRelaxesCategory(winCap(), category)).toBe(true);
    }
  });

  it("does NOT relax shell because Windows ASRT still has no process isolation", () => {
    expect(sandboxRelaxesCategory(winCap(), "shell")).toBe(false);
  });

  it("mac/linux full ASRT still relaxes ALL categories (dormancy preserved)", () => {
    const fullCap: SandboxCapability = {
      kind: "asrt",
      confidence: "verified",
      platform: "darwin",
      reason: "ASRT (Seatbelt) active — fs+process+network contained",
      confines: sandboxConfinementForPlatform("darwin", "full"),
    };
    for (const category of ["network", "write", "shell", "read", "meta"] as const) {
      expect(sandboxRelaxesCategory(fullCap, category)).toBe(true);
    }
  });
});


describe("windows sandbox — safe-env preserves SANDBOX_RUNTIME + proxy keys", () => {
  it("propagates SANDBOX_RUNTIME (the benign Windows marker ASRT emits)", () => {
    vi.stubEnv("PATH", "/usr/bin:/bin");
    // Preserve sandbox-injected environment values through the allowlist.
    const wrapped: NodeJS.ProcessEnv = {
      ...process.env,
      SANDBOX_RUNTIME: "1",
      HTTP_PROXY: "http://srt:tok@localhost:60080",
      HTTPS_PROXY: "http://srt:tok@localhost:60080",
    };
    const env = buildSandboxedChildEnv(wrapped);
    expect(env.SANDBOX_RUNTIME).toBe("1");
    expect(env.HTTP_PROXY).toBe("http://srt:tok@localhost:60080");
    expect(env.HTTPS_PROXY).toBe("http://srt:tok@localhost:60080");
  });

  it("still strips host secrets even with the Windows proxy set present", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-secret");
    const wrapped: NodeJS.ProcessEnv = {
      ...process.env,
      SANDBOX_RUNTIME: "1",
      HTTP_PROXY: "http://srt:tok@localhost:60080",
    };
    const env = buildSandboxedChildEnv(wrapped);
    expect(Object.prototype.hasOwnProperty.call(env, "ANTHROPIC_API_KEY")).toBe(false);
  });
});
