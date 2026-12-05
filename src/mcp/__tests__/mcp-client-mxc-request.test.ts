/** The contained MCP route end to end on the host side: McpClient → the real holder adapter → the real container request
 * builder and validator. Only the native entry (`spawnMxcConfinedChild`) and a synthetic Windows drive are stand-ins, so
 * an environment or working directory the validator would refuse fails here, not first on a Windows host. */
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { win32 as winPath } from "node:path";
import { windowsCommandLine } from "../../shared/windows-command-line.js";
import { mxcHolderCommand } from "../../permissions/mxc-holder-command.js";
import { MXC_FIXTURE_BOOTSTRAP } from "../../__tests__/support/mxc-supervisor.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { SYNTHETIC_MXC_STAGING_PARENT } from "../../__tests__/support/mxc-staging-parent.js";
import { escapeRegExp } from "../../shared/escape-reg-exp.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { prepareBundledMcpProjection } from "../plugin-mcp-projection.js";

const state = vi.hoisted(() => ({
  plan: undefined as unknown,
  requests: [] as ContainerRequest[],
  nativeStarts: 0,
}));

// Hoisted: the node:fs mock reads it while the imports above are still loading.
const NODE = vi.hoisted(() => "C:\\Program Files\\nodejs\\node.exe");
const SANDBOX = "C:\\ave\\mcp\\fs\\sandbox";
const STAGING_HOME_PATTERN = new RegExp(String.raw`^${escapeRegExp(SYNTHETIC_MXC_STAGING_PARENT)}\\[0-9a-f]{32}\\home$`, "u");

/** A server on owned streams answering the legacy handshake. */
function containedServer() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buffer = "";
  const results: Record<string, unknown> = {
    initialize: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fs", version: "1" } },
    "tools/list": { tools: [] },
  };
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, end)) as { id?: number; method: string };
      buffer = buffer.slice(end + 1);
      if (message.id === undefined) continue;
      const body = message.method in results ? { result: results[message.method] } : { error: { code: -32601, message: "Method not found" } };
      queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body })}\n`));
    }
  });
  let finish!: (value: { exitCode: number; timedOut: boolean }) => void;
  const completion = new Promise<{ exitCode: number; timedOut: boolean }>((resolve) => { finish = resolve; });
  return { process: { id: 5, stdin, stdout, stderr, completion, dispose: vi.fn(), diagnostics: {} },
    release: async () => finish({ exitCode: 0, timedOut: false }) };
}

// Every drive path below is synthetic, the host's state too, so on any host there is no backend state to check here;
// the state rule has its own tests.
vi.mock("../../permissions/confinement-state-paths.js", async (original) => ({
  ...await original<typeof import("../../permissions/confinement-state-paths.js")>(),
  declaredConfinementStatePaths: () => [],
}));
// The in-memory drive has no directory identities: recording the issued HOME is observed, not performed.
vi.mock("../../permissions/sandbox-home-registry.js", async (original) => ({
  ...await original<typeof import("../../permissions/sandbox-home-registry.js")>(),
  recordIssuedContainerHome: vi.fn(), forgetIssuedContainerHome: vi.fn(),
}));
vi.mock("../../permissions/confined-child.js", async (original) => {
  const actual = await original<typeof import("../../permissions/confined-child.js")>();
  const { buildMxcConfinedChildRequest } = await import("../../permissions/mxc-confined-child-request.js");
  const { MXC_FIXTURE_BOOTSTRAP } = await import("../../__tests__/support/mxc-supervisor.js");
  return {
    ...actual,
    liveMxcHolderWritableRoots: () => [],
    // The native entry's own admission is row 2's; this stand-in builds and validates the exact request it would send.
    spawnMxcConfinedChild: async (spec: Record<string, never>) => {
      state.nativeStarts += 1;
      state.requests.push(buildMxcConfinedChildRequest({ bootstrap: MXC_FIXTURE_BOOTSTRAP, command: spec.command, args: spec.args, cwd: spec.cwd,
        home: spec.home, temp: spec.temp, grants: { readwrite: spec.allowWrite, readonly: [...spec.allowRead, MXC_FIXTURE_BOOTSTRAP], denied: [] },
        baseEnv: spec.baseEnv, holderEnv: spec.holderEnv, proxyUrl: "http://127.0.0.1:43210" }));
      const server = containedServer();
      return { process: server.process, confinement: "windows-mxc", release: server.release };
    },
  };
});
vi.mock("../../permissions/sandbox-capability.js", async (original) => ({
  ...await original<typeof import("../../permissions/sandbox-capability.js")>(),
  getExtensionBackendPlan: () => state.plan,
}));
vi.mock("../../permissions/workspace-authorized-roots.js", () => ({ listAuthorizedWorkspaceRoots: () => [] }));
vi.mock("../../shared/ave-home.js", async (original) => ({
  ...await original<typeof import("../../shared/ave-home.js")>(),
  aveHome: () => "C:\\ave",
}));
// The staging parent start-up establishes under the runtime root, as a synthetic drive-letter path.
vi.mock("../../permissions/mxc-runtime-root.js", async (original) => {
  const { SYNTHETIC_MXC_STAGING_PARENT } = await import("../../__tests__/support/mxc-staging-parent.js");
  return {
    ...await original<typeof import("../../permissions/mxc-runtime-root.js")>(),
    mxcStagingParent: () => SYNTHETIC_MXC_STAGING_PARENT,
  };
});
// Synthetic drive-letter paths: the server executable is a file, staging directories exist once made.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const drive = (path: unknown): path is string => typeof path === "string" && /^[a-z]:\\/iu.test(path);
  const key = (path: string): string => winPath.normalize(path).toLowerCase();
  const dirs = new Set<string>();
  for (let dir = winPath.dirname(NODE); winPath.dirname(dir) !== dir; dir = winPath.dirname(dir)) dirs.add(key(dir));
  const present = (path: string): boolean => winPath.dirname(path) === path || key(path) === key(NODE) || dirs.has(key(path));
  const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  return {
    ...actual,
    existsSync: (path: unknown) => drive(path) ? present(path) : actual.existsSync(path as string),
    statSync: ((path: unknown, options?: unknown) => drive(path) ? { isFile: () => key(path) === key(NODE) }
      : actual.statSync(path as string, options as never)) as typeof actual.statSync,
    realpathSync: Object.assign((path: unknown) => drive(path) ? winPath.normalize(path) : actual.realpathSync(path as string), {
      native: (path: unknown) => {
        if (!drive(path)) return actual.realpathSync.native(path as string);
        if (!present(path)) throw missing();
        return winPath.normalize(path);
      },
    }),
    mkdirSync: ((path: unknown, options?: unknown) => {
      if (!drive(path)) return actual.mkdirSync(path as string, options as never);
      for (let dir = winPath.normalize(path); winPath.dirname(dir) !== dir; dir = winPath.dirname(dir)) dirs.add(key(dir));
      return undefined;
    }) as typeof actual.mkdirSync,
    lstatSync: ((path: unknown, options?: unknown) => {
      if (!drive(path)) return actual.lstatSync(path as string, options as never);
      if (!present(path)) throw missing();
      return { isSymbolicLink: () => false, isDirectory: () => key(path) !== key(NODE), isFile: () => key(path) === key(NODE) };
    }) as typeof actual.lstatSync,
    readdirSync: ((path: unknown, options?: unknown) => drive(path) ? [] : actual.readdirSync(path as string, options as never)) as typeof actual.readdirSync,
    renameSync: ((from: unknown, to: unknown) => drive(from) ? undefined : actual.renameSync(from as string, to as string)) as typeof actual.renameSync,
    rmdirSync: ((path: unknown) => drive(path) ? undefined : actual.rmdirSync(path as string)) as typeof actual.rmdirSync,
    writeFileSync: ((path: unknown, data: unknown, options?: unknown) => drive(path) ? undefined
      : actual.writeFileSync(path as string, data as string, options as never)) as typeof actual.writeFileSync,
    unlinkSync: ((path: unknown) => drive(path) ? undefined : actual.unlinkSync(path as string)) as typeof actual.unlinkSync,
  };
});

// Executable and root lookups are admitted on native path facts; on the synthetic drive they come from the drive above.
vi.mock("../../shared/windows-path-facts.js", async (original) => {
  const actual = await original<typeof import("../../shared/windows-path-facts.js")>();
  const fake = await import("node:fs");
  const facts = (path: string): ReturnType<typeof actual.pinWindowsPaths>[number] => {
    const exists = fake.existsSync(path);
    const directory = exists && winPath.normalize(path).toLowerCase() !== NODE.toLowerCase();
    const id = exists ? `0x${createHash("md5").update(winPath.normalize(path).toLowerCase()).digest("hex")}` : null;
    return { exists, canonical: exists ? winPath.normalize(path) : null, directory, attributes: directory ? 16 : 0,
      volumeSerial: exists ? "0x0000000000000007" : null, volumeSerialNumber: exists ? "0x0000000000000007" : null,
      fileId: id, fileIndex: id, changeTime: exists ? "0x0000000000000001" : null,
      fileSystemName: null, reparseTag: 0, reparseTarget: null, ancestors: [] };
  };
  return { ...actual, pinWindowsPaths: (paths: readonly string[]) => paths.map(path => {
    const ancestors = [];
    for (let parent = winPath.dirname(path); ; parent = winPath.dirname(parent)) {
      ancestors.unshift(facts(parent));
      if (parent === winPath.dirname(parent)) break;
    }
    return { ...facts(path), ancestors };
  }) };
});

// `renameDirectory` renames through node:fs/promises; drive-letter paths go to the in-memory drive above.
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const fake = await import("node:fs");
  return {
    ...actual,
    rename: async (from: string, to: string) => /^[a-z]:\\/iu.test(from) ? fake.renameSync(from, to) : actual.rename(from, to),
  };
});

const { McpClient } = await import("../mcp-client.js");
const { ToolRegistry } = await import("../../tools/registry.js");
const { unusedNetworkFetch } = await import("../../__tests__/support/network-fetch-stubs.js");
const { governanceWithPolicy, buildPolicy, stdioApproval } = await import("./test-helpers.js");
const { __resetWrappedMcpServersForTest } = await import("../../permissions/sandbox-capability.js");
const { planWindowsExtensionHolder } = await import("../../permissions/mxc-extension-readiness.js");
const { registerMxcReleaseGateEvidence } = await import("../../permissions/mxc-extension-admission.js");
const { MXC_RELEASE_GATE_EVIDENCE } = await import("../../__tests__/support/mxc-supervisor.js");
const { setProcessPlatform } = await import("../../__tests__/support/process-platform.js");

const REAL_PLATFORM = process.platform;
const RUNTIME_ENV = { SystemRoot: "C:\\Windows", APPDATA: "C:\\profile\\AppData\\Roaming", LOCALAPPDATA: "C:\\profile\\AppData\\Local", COMSPEC: "C:\\Windows\\System32\\cmd.exe", PATHEXT: ".COM;.EXE" };
const savedEnv: Record<string, string | undefined> = {};
let unregister: () => void;

function client(overrides: Record<string, unknown> = {}) {
  const config = { id: "fs", transport: "stdio" as const, command: NODE, args: ["server.js"], sandboxRoot: SANDBOX,
    env: { FS_MODE: "ro" }, apiKey: "k-123", apiKeyEnv: "FS_TOKEN", ...overrides };
  const approval = stdioApproval(config.id, config.command, { requiredAuth: "api-key", apiKeyEnv: "FS_TOKEN" });
  return new McpClient(config, governanceWithPolicy(buildPolicy([approval])), new ToolRegistry(), unusedNetworkFetch);
}

beforeEach(() => {
  setProcessPlatform("win32");
  for (const [name, value] of Object.entries(RUNTIME_ENV)) { savedEnv[name] = process.env[name]; process.env[name] = value; }
  state.plan = planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } });
  state.requests = [];
  state.nativeStarts = 0;
  __resetWrappedMcpServersForTest();
  unregister = registerMxcReleaseGateEvidence(MXC_RELEASE_GATE_EVIDENCE);
});

afterEach(() => {
  unregister();
  for (const [name, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  setProcessPlatform(REAL_PLATFORM);
  __resetWrappedMcpServersForTest();
});

withSourceHostResources();

describe("contained MCP request", () => {
  it("launches a prepared Agent Plugin server through the existing Windows dispatcher", async () => {
    const payload = winPath.dirname(NODE);
    const data = "C:\\ave\\agent-plugin-data\\fixture-kit";
    const { mkdirSync } = await import("node:fs");
    mkdirSync(data, { recursive: true });
    const args = ["./server.js", `--value=${payload}`, "", `\${UNKNOWN}`];
    const projection = prepareBundledMcpProjection({
      pluginId: "agent-plugin/fixture-kit", localId: "notes", pluginVersion: "1.0.0",
      activationId: "run", generationId: "a".repeat(64), fingerprint: "b".repeat(64),
    }, {
      transport: "stdio", command: NODE, args, cwd: payload, auth: "api-key", apiKeyEnv: "FS_TOKEN",
      env: { PLUGIN_ROOT: payload, PLUGIN_DATA: data, PythonUnbuffered: "configured", fs_token: "ignored" },
    }, "c".repeat(64), { bundledPayloadRoot: payload, pluginDataDir: data });
    const config = { ...projection.config, sandboxRoot: SANDBOX, apiKey: "fixture-key" };
    const governance = governanceWithPolicy(buildPolicy([projection.approval]));
    const mcp = new McpClient(config, governance, new ToolRegistry(), unusedNetworkFetch);
    try {
      await mcp.connect(undefined, { requireVerifiedCleanup: true });
      expect(mcp.getState().status).toBe("connected");
      expect(state.nativeStarts).toBe(1);
      expect(state.requests).toMatchObject([{
        command: mxcHolderCommand(MXC_FIXTURE_BOOTSTRAP, windowsCommandLine(NODE, args)), workingDirectory: payload,
        environment: { PLUGIN_ROOT: payload, PLUGIN_DATA: data, PYTHONUNBUFFERED: "configured", FS_TOKEN: "fixture-key" },
      }]);
      expect(state.requests[0]?.environment).not.toHaveProperty("fs_token");
    } finally {
      await mcp.disconnect(true);
    }
  });

  it("passes the container validator with the runtime variables, host-owned variables and sandbox-root cwd", async () => {
    const mcp = client({ env: { FS_MODE: "ro", APPDATA: "C:\\configured\\Roaming" } });
    await mcp.connect();
    await mcp.disconnect();
    const [request] = state.requests;
    expect(request!.environment).toMatchObject({ SYSTEMROOT: "C:\\Windows", COMSPEC: RUNTIME_ENV.COMSPEC,
      FS_MODE: "ro", FS_TOKEN: "k-123" });
    // The host's APPDATA/LOCALAPPDATA never reach the container, even when configured: both are the staging HOME.
    expect(request!.environment!.LOCALAPPDATA).toBe(request!.environment!.HOME);
    expect(request!.environment!.APPDATA).toBe(request!.environment!.HOME);
    expect(request!.environment!.LOCALAPPDATA).toMatch(STAGING_HOME_PATTERN);
    expect(request!.workingDirectory).toBe(SANDBOX);
    expect(request!.inheritDefaultEnvironment).toBe(false);
    const { parseMxcHolderCommand } = await import("../../permissions/mxc-holder-command.js");
    expect(parseMxcHolderCommand(request!.command)?.originalImage).toBe(NODE);
  });

  it("falls back to the private staging HOME as cwd only without a sandbox root", async () => {
    const mcp = client({ sandboxRoot: undefined });
    await mcp.connect();
    await mcp.disconnect();
    const [request] = state.requests;
    expect(request!.workingDirectory).toMatch(STAGING_HOME_PATTERN);
    expect(request!.workingDirectory).toBe(request!.environment!.HOME);
  });

  it("refuses a configured cwd outside the admitted roots before any native start, never widening them", async () => {
    const mcp = client({ cwd: "D:\\elsewhere" });
    await expect(mcp.connect()).rejects.toThrow(/working directory is outside this process's admitted folders/u);
    expect(state.nativeStarts).toBe(0);
    expect(state.requests).toHaveLength(0);
  });

  it("refuses a loader override by name, without its value, before any native start", async () => {
    const mcp = client({ env: { NODE_OPTIONS: "--require=C:\\secret-loader.js", ELECTRON_RUN_AS_NODE: "0" } });
    const refusal = await mcp.connect().then(() => undefined, (error: unknown) => error as Error & { code?: string });
    if (refusal === undefined) throw new Error("connect was expected to be refused");
    expect(refusal).toMatchObject({ code: "holder-environment-refused" });
    expect(refusal.message).toContain("ELECTRON_RUN_AS_NODE, NODE_OPTIONS");
    expect(refusal.message).not.toContain("secret-loader");
    expect(state.nativeStarts).toBe(0);
  });
});
