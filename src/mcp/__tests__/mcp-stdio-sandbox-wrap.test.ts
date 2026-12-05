vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original(), "linux"));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
// The platform is simulated, so PATH lookup is stubbed independently of this host's filesystem.
vi.mock("../../shared/host-program-path.js", async (original) => ({
  ...await original<typeof import("../../shared/host-program-path.js")>(),
  findHostProgram: (name: string) => `/resolved/${name}`,
  resolveHostProgram: (name: string) => `/resolved/${name}`,
}));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

/** Check external stdio-worker confinement wiring, sensitive-path denial, sanitized spawn environment, and capability attribution.
 * Mocks verify wrapping and fail-closed write scope, not native backend enforcement. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as hostPrograms from "../../shared/host-program-path.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

withSourceHostResources();

const spawnMock = vi.fn<
  (cmd: string, args?: readonly string[], opts?: unknown) => unknown
>();
const execFileSyncMock = vi.fn<
  (cmd: string, args?: readonly string[], opts?: unknown) => string
>();
// The module graph also loads the Linux holder launcher, which wraps `execFile` at import: the rest stays real.
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: (cmd: string, args?: readonly string[], opts?: unknown) =>
    spawnMock(cmd, args, opts),
  execFileSync: (cmd: string, args?: readonly string[], opts?: unknown) =>
    execFileSyncMock(cmd, args, opts),
}));

let gateActive = false;
vi.mock("../../permissions/asrt-sandbox.js", async original => ({
  ...await original<typeof import("../../permissions/asrt-sandbox.js")>(),
  isPluginWorkerConfinementActive: () => gateActive,
}));

// Module imports must come AFTER the mocks above.
import { McpClient } from "../mcp-client.js";
import { portableDirectoryIdentity, preparePortableStdioCwd } from "../portable-stdio-paths.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { ToolRegistry } from "../../tools/registry.js";
import {
  resolveReviewerSandboxCapability,
  setActiveSandboxCapability,
  __resetActiveSandboxCapabilityForTest,
  __resetWrappedMcpServersForTest,
  __resetSandboxBootOutcomeForTest,
  __resetSandboxRequestedAtBootForTest,
  isMcpServerWrapped,
  markSandboxGatePendingAtBoot,
  setPluginWorkerConfinementRequestedAtBoot,
  setSandboxBootOutcome,
} from "../../permissions/sandbox-capability.js";
import { aveHome } from "../../shared/ave-home.js";
import {
  governanceWithPolicy,
  stdioApproval,
  buildPolicy,
  FakeChildProcess,
} from "./test-helpers.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import type { McpStdioServerConfig } from "../types.js";

const REAL_PLATFORM = process.platform;

const coveragePath = (path: string) => path.replace(/[\\/]+$/, "").replace(/\\/g, "/");
const covers = (row: string, path: string) => {
  const parent = coveragePath(row);
  const child = coveragePath(path);
  return child === parent || child.startsWith(`${parent}/`);
};

it.each(["/", "\\"])("checks staged path coverage with %s separators", (separator) => {
  const staging = ["C:", "fixture", "browser-downloads"].join(separator);
  const staged = `${staging}${separator}0123456789abcdef0123456789abcdef`;
  expect(covers(`${staging}${separator}`, staged)).toBe(true);
  expect(covers(`${staging}-other`, staged)).toBe(false);
  expect(covers(staging, `${staging}-other${separator}file`)).toBe(false);
});

function handshakeResponses(serverName: string): FakeChildProcess["responses"] {
  return {
    "server/discover": (id) => ({
      id,
      resultType: "complete",
      ttlMs: 0,
      cacheScope: "public",
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
      serverInfo: { name: serverName, version: "1.0.0" },
    }),
    initialize: (id) => ({
      id,
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: serverName, version: "1.0.0" },
    }),
    "tools/list": () => ({ tools: [] }),
  };
}

beforeEach(() => {
  setProcessPlatform("darwin");
  // The faked win32 helper spawn reads the host's state location, which a POSIX host does not have.
  vi.stubEnv("LOCALAPPDATA", "C:\\Users\\alice\\AppData\\Local");
  vi.stubEnv("ProgramData", "C:\\ProgramData");
  spawnMock.mockReset();
  execFileSyncMock.mockReset();
  execFileSyncMock.mockImplementation((cmd, args) => {
    const script = Array.isArray(args) ? args[args.length - 1] : undefined;
    if (String(cmd).includes("\\Git\\") && script === "printf __ave_shell_ok__") {
      return "__ave_shell_ok__";
    }
    if (cmd === "where") {
      return "C:\\Program Files\\Git\\usr\\bin\\sh.exe";
    }
    throw new Error(`unexpected execFileSync in MCP ASRT wrap test: ${cmd}`);
  });
  gateActive = false;
  __resetActiveSandboxCapabilityForTest();
  __resetWrappedMcpServersForTest();
});

afterEach(() => {
  setProcessPlatform(REAL_PLATFORM);
  vi.unstubAllEnvs();
  __resetActiveSandboxCapabilityForTest();
  __resetWrappedMcpServersForTest();
});

describe("StdioTransport ordinary route", () => {
  it("starts the ordinary server and reports no confinement", async () => {
    const fake = new FakeChildProcess();
    fake.responses = handshakeResponses("fs");
    spawnMock.mockReturnValueOnce(fake);

    const gov = governanceWithPolicy(
      buildPolicy([stdioApproval("fs", "ave-mcp-fs")]),
    );
    const config: McpStdioServerConfig = {
      id: "fs",
      transport: "stdio",
      command: "ave-mcp-fs",
      args: ["--root", "/tmp"],
      cwd: "/tmp/package-generation",
      pluginDataDir: "/tmp/plugin-data",
      env: { PLUGIN_ROOT: "/tmp/package-generation", PLUGIN_DATA: "/tmp/plugin-data" },
      // Host would set this at connect time, but the gate is OFF so it is ignored.
      sandboxRoot: join(aveHome(), "mcp", "fs", "sandbox"),
    };
    const client = new McpClient(config, gov, new ToolRegistry(), unusedNetworkFetch);

    await client.connect();


    // The plain spawn ran with the UNMODIFIED resolved command + args.
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args] = spawnMock.mock.calls[0];
    expect(cmd).toBe("/resolved/ave-mcp-fs");
    expect(args).toEqual(["--root", "/tmp"]);
    expect((spawnMock.mock.calls[0]![2] as { cwd: string; env: Record<string, string> }).cwd).toBe("/tmp/package-generation");
    expect((spawnMock.mock.calls[0]![2] as { env: Record<string, string> }).env.PLUGIN_DATA).toBe("/tmp/plugin-data");
    // The server is NOT marked wrapped → reviewer stays none even gate-OFF.
    expect(isMcpServerWrapped("fs")).toBe(false);
    const cap = resolveReviewerSandboxCapability("mcp", "mcp_fs_read", "fs");
    expect(cap.kind).toBe("none");

    await client.disconnect();
  });
});

describe("StdioTransport — boot sandbox gate undecided (fail closed)", () => {
  afterEach(() => {
    __resetSandboxBootOutcomeForTest();
    __resetSandboxRequestedAtBootForTest();
  });

  function bootClient(): McpClient {
    const gov = governanceWithPolicy(buildPolicy([stdioApproval("fs", "ave-mcp-fs")]));
    return new McpClient(
      { id: "fs", transport: "stdio", command: "ave-mcp-fs", sandboxRoot: join(aveHome(), "mcp", "fs", "sandbox") },
      gov,
      new ToolRegistry(),
      unusedNetworkFetch,
    );
  }

  it.each([true, false])(
    "refuses to spawn while the boot gate has not recorded an outcome (confinement request flag %s)",
    async (requested) => {
      markSandboxGatePendingAtBoot();
      setPluginWorkerConfinementRequestedAtBoot(requested);

      await expect(bootClient().connect()).rejects.toThrow(
        "stdio MCP server 'fs' cannot start before the OS sandbox gate has decided",
      );
      expect(spawnMock).not.toHaveBeenCalled();

    },
  );

  it("connects plain once the gate recorded gate-off", async () => {
    markSandboxGatePendingAtBoot();
    setSandboxBootOutcome({ action: "skip", reason: "gate-off", onSignal: "off", dependencyErrors: [], causes: [] });
    const fake = new FakeChildProcess();
    fake.responses = handshakeResponses("fs");
    spawnMock.mockReturnValueOnce(fake);

    const client = bootClient();
    await client.connect();

    expect(spawnMock).toHaveBeenCalledTimes(1);

    await client.disconnect();
  });
});

describe("StdioTransport launch admission", () => {
  it.each([false, true])("refuses an unresolved POSIX executable with confinement %s", async (confined) => {
    gateActive = confined;
    const path = ":.:relative";
    const command = "missing-mcp";
    const lookup = vi.spyOn(hostPrograms, "resolveHostProgram").mockImplementationOnce(() => {
      throw new hostPrograms.HostProgramNotFoundError(`Program '${command}' was not found on PATH`);
    });
    try {
      vi.stubEnv("PATH", path);
      const gov = governanceWithPolicy(buildPolicy([stdioApproval("missing", command)]));
      const client = new McpClient({ id: "missing", transport: "stdio", command }, gov, new ToolRegistry(), unusedNetworkFetch);
      if (confined) {
        await expect(client.connect()).rejects.toThrow("MCP confinement requires a container holder");
        expect(lookup).not.toHaveBeenCalled();
      } else {
        await expect(client.connect()).rejects.toThrow(/was not found on PATH/u);
        expect(lookup).toHaveBeenCalledWith(command, expect.objectContaining({ PATH: path }));
      }

      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      lookup.mockRestore();
    }
  });

  it.each([false, true])("refuses a Windows current-drive-relative command with confinement %s", async (confined) => {
    setProcessPlatform("win32");
    gateActive = confined;
    const command = "\\Tools\\server.exe";
    const gov = governanceWithPolicy(buildPolicy([stdioApproval("relative", command)]));
    const client = new McpClient({ id: "relative", transport: "stdio", command }, gov, new ToolRegistry(), unusedNetworkFetch);
    await expect(client.connect()).rejects.toThrow(/mcp-command-relative-path: Use an absolute path or a program name on PATH/u);

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses a relative command with guidance before launching the server", async () => {
    gateActive = true;
    const command = "./server";
    const gov = governanceWithPolicy(buildPolicy([stdioApproval("relative", command)]));
    const client = new McpClient({ id: "relative", transport: "stdio", command }, gov, new ToolRegistry(), unusedNetworkFetch);
    await expect(client.connect()).rejects.toThrow(/mcp-command-relative-path: Use an absolute path or a program name on PATH/u);

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== "win32")("refuses a package cwd redirected at the ordinary process creation fence", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "portable-cwd-")));
    const packageRoot = join(root, "package");
    const dataRoot = join(root, "data");
    const ancestor = join(packageRoot, "ancestor");
    mkdirSync(join(ancestor, "work"), { recursive: true });
    mkdirSync(join(root, "work"));
    mkdirSync(dataRoot);
    const { cwd, assertCurrent } = preparePortableStdioCwd("./ancestor/work", packageRoot, dataRoot, portableDirectoryIdentity(dataRoot));
    const command = "ave-mcp-fs";
    const lookup = vi.spyOn(hostPrograms, "resolveHostProgram").mockImplementationOnce(() => {
      renameSync(ancestor, `${ancestor}-previous`);
      symlinkSync(root, ancestor, "dir");
      return "/resolved/ave-mcp-fs";
    });
    const client = new McpClient({ id: "cwd", transport: "stdio", command, cwd, bundledPayloadRoot: packageRoot, pluginDataDir: dataRoot },
      governanceWithPolicy(buildPolicy([stdioApproval("cwd", command)])), new ToolRegistry(), unusedNetworkFetch,
      undefined, undefined, undefined, assertCurrent);
    try {
      await expect(client.connect()).rejects.toThrow(/resolves outside its root/u);

      expect(spawnMock).not.toHaveBeenCalled();

    } finally {
      lookup.mockRestore();
      await client.disconnect();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses Windows MCP when confinement lacks a container entry", async () => {
    setProcessPlatform("win32");
    gateActive = true;
    const command = "C:/fixture/server.exe";
    const gov = governanceWithPolicy(buildPolicy([stdioApproval("fs", command)]));
    const client = new McpClient({ id: "fs", transport: "stdio", command }, gov, new ToolRegistry(), unusedNetworkFetch);
    await expect(client.connect()).rejects.toThrow(/requires the managed entry/);
    expect(spawnMock).not.toHaveBeenCalled();

  });
});

describe("resolveReviewerSandboxCapability — MCP reviewer attribution", () => {
  beforeEach(() => {
    setActiveSandboxCapability({
      kind: "asrt",
      confidence: "verified",
      platform: "darwin",
      reason: "ASRT (Seatbelt) active — fs+process+network contained",
      confines: { filesystem: true, process: true, network: true },
    });
  });

  it("reports no confinement for an ordinary server under a confined host", () => {
    gateActive = true;
    expect(isMcpServerWrapped("other")).toBe(false);
    const cap = resolveReviewerSandboxCapability("mcp", "mcp_other_x", "other");
    expect(cap.kind).toBe("none");
  });

  it("reports no confinement after the gate is off", () => {
    __resetWrappedMcpServersForTest();
    gateActive = false;
    const cap = resolveReviewerSandboxCapability("mcp", "mcp_fs_read", "fs");
    expect(cap.kind).toBe("none");
  });

  it("reports none for an mcp call with NO serverId (back-compat default)", () => {
    gateActive = true;
    const cap = resolveReviewerSandboxCapability("mcp", "mcp_fs_read");
    expect(cap.kind).toBe("none");
  });
});
