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
import { once } from "node:events";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

vi.mock("../../main/managed-child-processes.js", async original => (await import("../../__tests__/support/ungated-managed-spawn.js"))
  .withoutLaunchGate(await original()));
vi.mock("../../permissions/os-sandbox.js", async original => ({
  ...await original<typeof import("../../permissions/os-sandbox.js")>(),
}));

// Module imports must come AFTER the mocks above.
import { makeMcpTrustManager, mockMcpProcessGroup } from "../../__tests__/support/mcp-trust.js";
import { t } from "../../i18n/index.js";
import { userServerFingerprint, userServerTrustSecretId } from "../user-server-trust.js";
import { McpClient, scrubSecrets } from "../mcp-client.js";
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
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import {
  governanceWithPolicy,
  stdioApproval,
  buildPolicy,
  FakeChildProcess,
} from "./test-helpers.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import type { McpStdioServerConfig } from "../types.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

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
    throw new Error(`unexpected execFileSync in MCP sandbox wrap test: ${cmd}`);
  });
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
  it.each([
    { oversized: false, tail: "before exit" },
    { oversized: true, tail: "before exit" },
    { oversized: false, tail: "after exit" },
    { oversized: true, tail: "after exit" },
    { oversized: false, tail: "truncated" },
    { oversized: false, tail: "missing" },
  ])("keeps an early exit cause only in the redacted log (oversized: $oversized, tail: $tail)", async ({ oversized, tail }) => {
    using warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fakeToken = (letter: string) => `ghp_${letter.repeat(40)}`;
    const output = [
      "starting /home/testuser/app",
      "x".repeat(455), fakeToken("Q"),
      "y".repeat(300), fakeToken("R"),
      "z".repeat(500), fakeToken("S"),
      "w".repeat(458), "C:\\Users\\testuser\\app: missing module",
    ].join(" ");
    const split = output.indexOf("QQQQ") + 18;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-start-")));
    vi.stubEnv("AVE_HOME", root);
    const path = join(root, "servers.json");
    const config = { id: "notes", transport: "stdio" as const, command: "notes" };
    writeFileSync(path, JSON.stringify({ servers: [config] }));
    const manager = makeMcpTrustManager(join(root, "policy.json"), path, {
      getSecret: async () => userServerFingerprint(config), setSecret: vi.fn(), deleteSecret: vi.fn(),
    });
    const child = new FakeChildProcess();
    const drained = once(child.stderr, "end");
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stderr.write(output.slice(0, split));
        if (oversized) child.stderr.write("x".repeat(256 * 1024));
        if (tail === "before exit") child.stderr.end(output.slice(split));
        child.exitCode = 1;
        child.emit("exit", 1, null);
      });
      return child;
    });
    try {
      if (tail === "missing") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await expect(manager.connectServer(config)).rejects.toThrow(t("be_mcpClient.processExitedUnexpectedly"));
      if (tail !== "before exit") {
        expect(warnings.mock.calls.some(([message]) => String(message).includes("notes stderr:"))).toBe(false);
      }
      if (tail === "missing") {
        await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mcpStdioStopMs);
        expect(child.stderr.destroyed).toBe(true);
      } else if (tail === "truncated") {
        const closed = once(child.stderr, "close");
        child.stderr.destroy();
        await closed;
      } else {
        if (tail === "after exit") child.stderr.end(output.slice(split));
        await drained;
      }
      child.emit("close", 1, null);
      const lines = warnings.mock.calls.filter(([message]) => String(message).includes("notes stderr:"));
      expect(lines).toHaveLength(1);
      const text = String(lines[0]?.[1]);
      if (tail === "missing" || tail === "truncated") {
        expect(text).toBe("[incomplete startup output omitted]");
      } else if (oversized) {
        expect(text).toBe("[oversized startup output omitted]");
      } else {
        expect(text).toContain("starting");
        expect(text).toContain("missing module");
      }
      expect(text).not.toMatch(/testuser|ghp_|Q{4}|R{4}|S{4}|y{100}/);
      expect(text.length).toBeLessThanOrEqual(1_000);
      expect(scrubSecrets(output)).toHaveLength(120);
    } finally {
      vi.useRealTimers();
      await manager.disconnectAll();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["linux", "darwin"] as const)("prevents an inherited spawn after On is selected during %s command resolution", async platform => {
    setProcessPlatform(platform);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-create-")));
    vi.stubEnv("AVE_HOME", root);
    const path = join(root, "servers.json");
    const config = { id: "notes", transport: "stdio" as const, command: "notes" };
    writeFileSync(path, JSON.stringify({ servers: [config] }));
    const manager = makeMcpTrustManager(join(root, "policy.json"), path, {
      getSecret: async key => key === userServerTrustSecretId(config.id) ? userServerFingerprint(config) : null,
      setSecret: vi.fn(), deleteSecret: vi.fn(),
    });
    const lookup = vi.spyOn(hostPrograms, "resolveHostProgram").mockImplementationOnce(() => {
      writeFileSync(path, JSON.stringify({ servers: [{ ...config, sandboxEnabled: true }] }));
      return "/resolved/notes";
    });
    try {
      await expect(manager.connectServer(config)).rejects.toThrow("mcp-trust-stale");
      expect(lookup).toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["Stop", "Quit", "timeout", "gesture", "definition", "policy", "cancel"])("tracks host exit independently of inherited pipes during %s", async scenario => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-stop-")));
    vi.stubEnv("AVE_HOME", root);
    const path = join(root, "servers.json");
    const config = { id: "notes", transport: "stdio" as const, command: "notes" };
    writeFileSync(path, JSON.stringify({ servers: [config] }));
    const stored = new Map<string, string>();
    const manager = makeMcpTrustManager(join(root, "policy.json"), path, {
      getSecret: async key => stored.get(key) ?? null,
      setSecret: async (key, value) => { stored.set(key, value); }, deleteSecret: vi.fn(),
    });
    // Keep the host's path syntax out of the simulated command. Image review still stats a real file.
    const executable = join(root, "notes");
    writeFileSync(executable, "fixture");
    const lookup = vi.spyOn(hostPrograms, "resolveHostProgram").mockReturnValue(executable);
    const child = Object.assign(new FakeChildProcess(), { pid: MADE_UP_PID });
    const group = mockMcpProcessGroup(child);
    child.responses = handshakeResponses("notes");
    let present = true;
    child.responses["tools/list"] = () => {
      if (scenario === "gesture") present = false;
      if (scenario === "definition") writeFileSync(path, JSON.stringify({ servers: [config] }));
      if (scenario === "policy") {
        const policy = buildPolicy([]);
        writeFileSync(join(root, "policy.json"), JSON.stringify({ ...policy, globalRules: { ...policy.globalRules, allowUserApprovedServers: false } }));
        (manager as unknown as { governance: { reloadPolicy(): void } }).governance.reloadPolicy();
      }
      if (scenario === "cancel") void manager.killSwitch(config.id);
      return { tools: [] };
    };
    spawnMock.mockReturnValueOnce(child);
    try {
      const { image, fingerprint } = (await manager.getManagementState()).servers.notes;
      if (!image) throw new Error("Expected a reviewed image");
      const start = manager.startServer(config.id, fingerprint, { mode: "off", image: image.identity }, () => present);
      if (["definition", "policy", "cancel"].includes(scenario)) {
        await expect(start).rejects.toThrow();
        expect(spawnMock).toHaveBeenCalledOnce();
        expect(child.exitCode).toBe(0);
        // A stop leaves no row; a refusal leaves only its reason.
        expect(manager.listServers()).toEqual(scenario === "cancel" ? []
          : [{ id: "notes", status: "error", registeredTools: [], lastError: expect.stringContaining(scenario === "definition" ? "Server configuration changed" : "notes") }]);
        return;
      }
      await expect(start).resolves.toMatchObject({ connected: true });
      const signal = vi.spyOn(child, "kill").mockReturnValue(true);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const stop = scenario === "Quit" ? manager.disconnectAll() : manager.killSwitch(config.id);
      const result = stop.then(() => "done", (error: Error) => error.message);
      await vi.waitFor(() => expect(signal).toHaveBeenCalled());
      expect(manager.listServers()).toHaveLength(1);
      if (scenario === "timeout") {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await Promise.race([result, "pending"])).toContain("mcp-stop-timeout");
        expect(manager.listServers()).toMatchObject([{ status: "error", registeredTools: [] }]);
        child.exitCode = 0;
        child.emit("exit", 0, null);
        await manager.killSwitch(config.id);
        expect(signal.mock.calls.filter(([name]) => name === "SIGTERM")).toHaveLength(1);
      } else {
        child.exitCode = 0;
        child.emit("exit", 0, null);
        await vi.advanceTimersByTimeAsync(1);
        expect(await Promise.race([result, "pending"])).toBe("done");
      }
      vi.useRealTimers();
      if (scenario === "Stop") await expect(manager.startServer(config.id,
        userServerFingerprint({ ...config, sandboxEnabled: false }), { mode: "on" }, () => true)).resolves.toMatchObject({ pending: "restart" });
      expect(manager.listServers()).toHaveLength(0);
      expect(spawnMock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      group.mockRestore();
      lookup.mockRestore();
      child.emit("close", 0, null);
      rmSync(root, { recursive: true, force: true });
    }
  });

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

  function bootClient(sandboxEnabled?: boolean): McpClient {
    const gov = governanceWithPolicy(buildPolicy([stdioApproval("fs", "ave-mcp-fs")]));
    return new McpClient(
      { id: "fs", transport: "stdio", command: "ave-mcp-fs", sandboxRoot: join(aveHome(), "mcp", "fs", "sandbox"),
        ...(sandboxEnabled === undefined ? {} : { sandboxEnabled }) },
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

  it("never takes a host exception for a required holder or a withdrawn local choice", async () => {
    setPluginWorkerConfinementRequestedAtBoot(false);
    await expect(bootClient(true).connect()).rejects.toThrow("mcp-policy-refused");
    await expect(bootClient(false).connect()).rejects.toThrow("mcp-owner-required");
    const present = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    await expect(bootClient(false).connect(undefined, { hostChoice: { owner: present, image: "stale" } })).rejects.toThrow("mcp-owner-required");
    expect(present).toHaveBeenCalledTimes(2);
    setPluginWorkerConfinementRequestedAtBoot(true, true);
    await expect(bootClient(false).connect(undefined, { hostChoice: { owner: () => true, image: "stale" } })).rejects.toThrow("mcp-isolation-forced");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("connects plain once the gate recorded gate-off", async () => {
    markSandboxGatePendingAtBoot();
    setSandboxBootOutcome({ action: "skip", reason: "gate-off", onSignal: "off", dependencyErrors: [], causes: [] });
    const fake = new FakeChildProcess();
    fake.responses = handshakeResponses("fs");
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => fake.stderr.write("a".repeat(200)));
      return fake;
    });

    using warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = bootClient();
    await client.connect();
    fake.stderr.write("b".repeat(200));
    const lines = warnings.mock.calls.filter(([message]) => String(message).includes(" stderr:"));
    expect(lines.map(([, text]) => text)).toEqual(["a".repeat(120), "b".repeat(120)]);

    expect(spawnMock).toHaveBeenCalledTimes(1);

    await client.disconnect();
  });
});

describe("StdioTransport launch admission", () => {
  it("refuses an unresolved POSIX executable", async () => {
    const path = ":.:relative";
    const command = "missing-mcp";
    const lookup = vi.spyOn(hostPrograms, "resolveHostProgram").mockImplementationOnce(() => {
      throw new hostPrograms.HostProgramNotFoundError(`Program '${command}' was not found on PATH`);
    });
    try {
      vi.stubEnv("PATH", path);
      const gov = governanceWithPolicy(buildPolicy([stdioApproval("missing", command)]));
      const client = new McpClient({ id: "missing", transport: "stdio", command }, gov, new ToolRegistry(), unusedNetworkFetch);
      await expect(client.connect()).rejects.toThrow(/was not found on PATH/u);
      expect(lookup).toHaveBeenCalledWith(command, expect.objectContaining({ PATH: path }));

      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      lookup.mockRestore();
    }
  });

  it("refuses a Windows current-drive-relative command", async () => {
    setProcessPlatform("win32");
    const command = "\\Tools\\server.exe";
    const gov = governanceWithPolicy(buildPolicy([stdioApproval("relative", command)]));
    const client = new McpClient({ id: "relative", transport: "stdio", command }, gov, new ToolRegistry(), unusedNetworkFetch);
    await expect(client.connect()).rejects.toThrow(/mcp-command-relative-path: Use an absolute path or a program name on PATH/u);

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses a relative command with guidance before launching the server", async () => {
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
    const { cwd, assertCurrent } = await preparePortableStdioCwd("./ancestor/work", packageRoot, dataRoot, await portableDirectoryIdentity(dataRoot));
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
});

describe("resolveReviewerSandboxCapability — MCP reviewer attribution", () => {
  beforeEach(() => {
    setActiveSandboxCapability({
      kind: "os-sandbox",
      confidence: "verified",
      platform: "darwin",
      reason: "the sandbox runtime (Seatbelt) active — fs+process+network contained",
      confines: { filesystem: true, process: true, network: true },
    });
  });

  it("reports no confinement for an ordinary server under a confined host", () => {
    expect(isMcpServerWrapped("other")).toBe(false);
    const cap = resolveReviewerSandboxCapability("mcp", "mcp_other_x", "other");
    expect(cap.kind).toBe("none");
  });

  it("reports no confinement after the wrapped servers reset", () => {
    __resetWrappedMcpServersForTest();
    const cap = resolveReviewerSandboxCapability("mcp", "mcp_fs_read", "fs");
    expect(cap.kind).toBe("none");
  });

  it("reports none for an mcp call with NO serverId (back-compat default)", () => {
    const cap = resolveReviewerSandboxCapability("mcp", "mcp_fs_read");
    expect(cap.kind).toBe("none");
  });
});
