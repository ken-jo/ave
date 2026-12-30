import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentPluginComponents } from "../../marketplace/catalog/types.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import * as pathFacts from "../../shared/windows-path-facts.js";
import * as drives from "../../shared/windows-drive-locality.js";
import { verifyLocalFilesystemChain } from "../../shared/shell-filesystem-path.js";
import * as localPaths from "../../shared/local-path-io.js";
import { validatePortableStdioEnvironment } from "../portable-stdio.js";
import { resolveRuntimeMcp } from "../agent-plugin-mcp.js";
import { discoverPortableMcp, parsePortableMcp, projectPortableMcp } from "../portable-mcp.js";

vi.mock("../../shared/windows-path-facts.js", async original =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));

const SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const roots: string[] = [];
withSourceHostResources();
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(command: string, args: string[] = [], cwd?: string, env?: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "agent-plugin-mcp-"));
  roots.push(root);
  const generationRoot = join(root, "generation");
  const dataDir = join(root, "data");
  mkdirSync(join(generationRoot, "server"), { recursive: true });
  mkdirSync(dataDir);
  writeFileSync(join(generationRoot, "server", "run"), "server payload", { mode: 0o755 });
  writeFileSync(join(generationRoot, "server.js"), "server payload");
  writeFileSync(join(generationRoot, "config.json"), "{}");
  const parsed = parsePortableMcp(JSON.stringify({ $schema: SCHEMA, mcpServers: { local: { type: "stdio", command, args, ...(cwd ? { cwd } : {}), ...(env ? { env } : {}) } } }));
  const projected = projectPortableMcp(parsed);
  const staticServers = { local: { ...projected.local!, digest: "a".repeat(64) } } as AgentPluginComponents["mcpServers"];
  const files = ["server/run", "server.js"].map(path => ({ path, data: Buffer.from("server payload") }));
  return { staticServers, generationRoot, dataDir, activation: { packageName: "kit", version: "1.0.0", generationRoot, dataDir, activationId: "run-a", generationId: "tree-a", diagnosticSubjects: new Map([["local", "mcp.json#local"]]), approvalDigests: { local: "c".repeat(64) }, files } };
}

describe("agent plugin MCP runtime resolution", () => {
  it.each([
    ["npx", ["-y", "example-server@1.2.3", "--data", "${PLUGIN_DATA}/db"]],
    ["npx", ["-y", "@example/server@1.2.3"]],
    ["uvx", ["example-server==1.2.3"]],
    ["uvx", ["--from", "example-server==1.2.3", "example-cli"]],
    ["docker", ["run", "-i", "--rm", "ghcr.io/example/server:1.2.3"]],
    ["docker", ["run", "-i", "--rm", `example/server@sha256:${"a".repeat(64)}`]],
    ["./server/run", ["${PLUGIN_ROOT}/config.json"]],
    ["node", ["${PLUGIN_ROOT}/server.js"]],
    ["bun", ["./server/run"]],
  ])("resolves a pinned %s launcher without treating its package literal as a path", async (command, args) => {
    const item = fixture(command, args);
    const projection = (await resolveRuntimeMcp(item.staticServers, item.activation)).projections[0]!;
    expect(projection.owner.pluginId).toBe("agent-plugin/kit");
    expect(projection.approval.bundled).toMatchObject({ package: "agent-plugin/kit", server: "local" });
    expect(projection.approval.maxTools).toBe(2_048);
    expect(projection.config.transport).toBe("stdio");
    if (projection.config.transport !== "stdio") return;
    expect(projection.config.cwd).toBe(realpathSync(item.generationRoot));
    expect(projection.config.pluginDataDir).toBe(realpathSync(item.dataDir));
    expect(projection.config.bundledPayloadRoot).toBe(realpathSync(item.generationRoot));
    expect(projection.config.env).toMatchObject({ PLUGIN_ROOT: realpathSync(item.generationRoot), PLUGIN_DATA: realpathSync(item.dataDir) });
    if (command.startsWith("./")) expect(projection.config.command).toBe(join(realpathSync(item.generationRoot), "server", "run"));
    else expect(projection.config.command).toBe(command);
    if (command === "node" || command === "bun") expect(isAbsolute(projection.config.args?.[0] ?? "")).toBe(true);
    if (command === "npx" && args.includes(`\${PLUGIN_DATA}/db`)) expect(projection.config.args?.at(-1)).toBe(`${realpathSync(item.dataDir)}/db`);
  });

  it("keeps the static projection free of roots, activation ids and secrets", async () => {
    const item = fixture("node", [`\${PLUGIN_ROOT}/server/run`], `\${PLUGIN_DATA}`);
    const snapshot = JSON.stringify(item.staticServers);
    const projection = (await resolveRuntimeMcp(item.staticServers, item.activation)).projections[0]!;
    expect(JSON.stringify(item.staticServers)).toBe(snapshot);
    expect(snapshot).not.toContain(item.generationRoot);
    expect(snapshot).not.toContain(item.dataDir);
    expect(snapshot).not.toContain("run-a");
    expect(projection.config.transport === "stdio" && projection.config.cwd).toBe(realpathSync(item.dataDir));
  });

  it("binds approval to the prepared launch and refuses an activation without digest evidence", async () => {
    const item = fixture("node", ["./server/run"]);
    const [projection] = (await resolveRuntimeMcp(item.staticServers, item.activation)).projections;
    expect(projection?.declarationApprovalDigest).toBe("c".repeat(64));
    expect(projection?.approvalDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(projection?.approvalDigest).not.toBe(projection?.declarationApprovalDigest);
    expect((await resolveRuntimeMcp(item.staticServers, { ...item.activation, approvalDigests: { local: null } })).projections[0]!.approvalDigest).toBeNull();
    await expect(resolveRuntimeMcp(item.staticServers, { ...item.activation, approvalDigests: {} })).rejects.toThrow(/has no approval digest/u);
  });

  describe("PLUGIN_DATA expansion and working directory containment", () => {
    function withDataLink(env: Record<string, string>, args: string[] = ["./server/run"]) {
      const item = fixture("node", args, undefined, env);
      mkdirSync(join(item.dataDir, "real"));
      symlinkSync(join(item.dataDir, "real"), join(item.dataDir, "link"), "dir");
      return item;
    }

    it.runIf(process.platform !== "win32")("leaves paths in argv and environment for the child to interpret", async () => {
      const item = withDataLink({ CONFIG: `\${PLUGIN_DATA}/link/cfg`, MISSING: `\${PLUGIN_DATA}/gone` }, ["./server/run", `\${PLUGIN_DATA}/link/cfg`]);
      symlinkSync(join(item.dataDir, "missing-target"), join(item.dataDir, "gone"));
      const dataRoot = realpathSync(item.dataDir);
      const { projections, diagnostics } = await resolveRuntimeMcp(item.staticServers, item.activation);
      expect(diagnostics).toEqual([]);
      expect(projections[0]?.config).toMatchObject({
        args: [join(realpathSync(item.generationRoot), "server", "run"), `${dataRoot}/link/cfg`],
        env: { CONFIG: `${dataRoot}/link/cfg`, MISSING: `${dataRoot}/gone` },
      });
    });

    it.runIf(process.platform !== "win32")("still resolves an env value whose PLUGIN_DATA path has no link, existing or not", async () => {
      const item = withDataLink({ CONFIG: "${PLUGIN_DATA}/real/cfg", ROOT_DATA: "${PLUGIN_DATA}" });
      const projection = (await resolveRuntimeMcp(item.staticServers, item.activation)).projections[0]!;
      expect(projection.config.transport).toBe("stdio");
      if (projection.config.transport !== "stdio") return;
      expect(projection.config.env).toMatchObject({
        CONFIG: join(realpathSync(item.dataDir), "real", "cfg"),
        ROOT_DATA: realpathSync(item.dataDir),
      });
    });

    it.runIf(process.platform !== "win32")("refuses a cwd that passes through a symlink under PLUGIN_DATA", async () => {
      const item = fixture("node", [`\${PLUGIN_ROOT}/server/run`], `\${PLUGIN_DATA}/link`);
      mkdirSync(join(item.dataDir, "real"));
      symlinkSync(join(item.dataDir, "real"), join(item.dataDir, "link"), "dir");
      expect((await resolveRuntimeMcp(item.staticServers, item.activation)).diagnostics)
        .toMatchObject([{ reason: "working-directory" }]);
    });

    it.runIf(process.platform !== "win32")("refuses a cwd that names a dangling symlink under PLUGIN_DATA", async () => {
      const item = fixture("node", [`\${PLUGIN_ROOT}/server/run`], `\${PLUGIN_DATA}/gone`);
      symlinkSync(join(item.dataDir, "missing-target"), join(item.dataDir, "gone"));
      expect((await resolveRuntimeMcp(item.staticServers, item.activation)).diagnostics)
        .toMatchObject([{ reason: "working-directory" }]);
    });

    it("still accepts a plain directory under PLUGIN_DATA as cwd", async () => {
      const item = fixture("node", [`\${PLUGIN_ROOT}/server/run`], `\${PLUGIN_DATA}/work`);
      mkdirSync(join(item.dataDir, "work"));
      const projection = (await resolveRuntimeMcp(item.staticServers, item.activation)).projections[0]!;
      expect(projection.config.transport === "stdio" && projection.config.cwd).toBe(join(realpathSync(item.dataDir), "work"));
    });

    // The host creates PLUGIN_DATA; a root that is itself a link could be repointed after the check, in any form.
    it.runIf(process.platform !== "win32").each([
      ["env, bare", undefined, { CONFIG: "${PLUGIN_DATA}" }],
      ["env, subpath", undefined, { CONFIG: "${PLUGIN_DATA}/cfg" }],
      ["cwd, bare", "${PLUGIN_DATA}", undefined],
      ["cwd, subpath", "${PLUGIN_DATA}/work", undefined],
    ] as const)("refuses a symlinked PLUGIN_DATA root (%s)", async (_case, cwd, env) => {
      const item = fixture("node", ["./server/run"], cwd, env ? { ...env } : undefined);
      mkdirSync(join(item.dataDir, "work"));
      const linkedRoot = `${item.dataDir}-link`;
      symlinkSync(item.dataDir, linkedRoot, "dir");
      await expect(resolveRuntimeMcp(item.staticServers, { ...item.activation, dataDir: linkedRoot })).rejects.toThrow(/the plugin data root .* is a symlink/u);
    });

    it("still resolves bare and subpath PLUGIN_DATA env and cwd against a plain root", async () => {
      const item = fixture("node", [`\${PLUGIN_ROOT}/server/run`], `\${PLUGIN_DATA}/work`, { BARE: `\${PLUGIN_DATA}`, SUB: `\${PLUGIN_DATA}/cfg` });
      mkdirSync(join(item.dataDir, "work"));
      const projection = (await resolveRuntimeMcp(item.staticServers, item.activation)).projections[0]!;
      expect(projection.config.transport).toBe("stdio");
      if (projection.config.transport !== "stdio") return;
      const dataRoot = realpathSync(item.dataDir);
      expect(projection.config.cwd).toBe(join(dataRoot, "work"));
      expect(projection.config.env).toMatchObject({ BARE: dataRoot, SUB: `${dataRoot}/cfg` });
    });

  });
});

it.each(["./missing", "./server/run"])("isolates a missing or non-directory cwd %s", async cwd => {
  const item = fixture("./server/run");
  const healthy = item.staticServers.local;
  if (!healthy) throw new Error("Missing fixture server");
  const result = await resolveRuntimeMcp({
    "a-refused": { ...healthy, cwd }, local: healthy,
  } as AgentPluginComponents["mcpServers"], {
    ...item.activation, diagnosticSubjects: new Map([["a-refused", "mcp.json#a-refused"], ["local", "mcp.json#local"]]),
    approvalDigests: { "a-refused": null, local: item.activation.approvalDigests.local },
  });
  expect(result.diagnostics).toEqual([{ packageName: "kit", severity: "warning", stage: "preparation",
    subject: "mcp.json#a-refused", reason: "working-directory" }]);
  expect(result.projections.map(({ owner }) => owner.localId)).toEqual(["local"]);
});

it.runIf(process.platform !== "win32")("refuses a package executable without its execute bit", async () => {
  const item = fixture("./server/run");
  expect((await resolveRuntimeMcp(item.staticServers, item.activation)).projections).toHaveLength(1);
  rmSync(join(item.generationRoot, "server", "run"));
  writeFileSync(join(item.generationRoot, "server", "run"), "server payload", { mode: 0o644 });
  const result = await resolveRuntimeMcp(item.staticServers, item.activation);
  expect(result.projections).toEqual([]);
  expect(result.diagnostics).toMatchObject([{ reason: "package-executable" }]);
});

it("refuses HTTP URL controls at discovery and prepares the healthy sibling", async () => {
  const discovery = discoverPortableMcp(JSON.stringify({ $schema: SCHEMA, mcpServers: {
    refused: { type: "streamable-http", url: "https://example.test/refused\n" },
    healthy: { type: "streamable-http", url: "https://example.test/healthy" },
  } }), {});
  if (!discovery.ok) throw new Error("Expected a valid MCP envelope");
  expect(discovery.failures).toEqual([{ subject: "mcp.json#refused", reason: "invalid-server" }]);
  const item = fixture("./server/run");
  const servers = Object.fromEntries(Object.entries(discovery.projected)
    .map(([name, server]) => [name, { ...server, digest: "a".repeat(64) }]));
  const { projections, diagnostics } = await resolveRuntimeMcp(servers, {
    ...item.activation, diagnosticSubjects: discovery.subjects, approvalDigests: { healthy: null },
  });
  expect(diagnostics).toEqual([]);
  expect(projections.map(({ config }) => config)).toMatchObject([{ transport: "http", url: "https://example.test/healthy" }]);
});

it("expands exact placeholders once while preserving opaque argument boundaries and a physical working directory", async () => {
  const item = fixture("node", ["./run", "./value", "../value", `--option=\${PLUGIN_ROOT}:\${PLUGIN_DATA}:\${PLUGIN_ROOT}`, `\${UNKNOWN}`, ""],
    "./server/./", { CONFIG: `pre:\${PLUGIN_ROOT}:\${PLUGIN_DATA}:\${UNKNOWN}`, LITERAL: "./config.json" });
  const generationRoot = join(item.generationRoot, `\${PLUGIN_DATA}`);
  mkdirSync(join(generationRoot, "server"), { recursive: true });
  writeFileSync(join(generationRoot, "server", "run"), "server payload");
  const packageRoot = realpathSync(generationRoot);
  const dataRoot = realpathSync(item.dataDir);
  const { projections, diagnostics } = await resolveRuntimeMcp(item.staticServers, { ...item.activation, generationRoot });
  expect(diagnostics).toEqual([]);
  expect(projections[0]?.config).toMatchObject({
    command: "node", cwd: join(packageRoot, "server"),
    args: [join(packageRoot, "server", "run"), "./value", "../value", `--option=${packageRoot}:${dataRoot}:${packageRoot}`, `\${UNKNOWN}`, ""],
    env: { PLUGIN_ROOT: packageRoot, PLUGIN_DATA: dataRoot, CONFIG: `pre:${packageRoot}:${dataRoot}:\${UNKNOWN}`, LITERAL: "./config.json" },
  });
});

it.runIf(process.platform !== "win32")("refuses an escaping directory even when dot segments would hide it", async () => {
  const item = fixture("./server/run", [], "./server/out/../");
  symlinkSync(item.dataDir, join(item.generationRoot, "server", "out"), "dir");
  expect((await resolveRuntimeMcp(item.staticServers, item.activation)).diagnostics).toMatchObject([{ reason: "working-directory" }]);
});

it("admits dot segments whose lexical and physical walks stay within the selected root", async () => {
  const item = fixture("./server/run", [], "./server/..");
  expect((await resolveRuntimeMcp(item.staticServers, item.activation)).projections[0]?.config)
    .toMatchObject({ cwd: realpathSync(item.generationRoot) });
});

it.runIf(process.platform !== "win32")("substitutes an embedded cwd token before walking its directory", async () => {
  const item = fixture("./server/run", [], `./prefix\${PLUGIN_DATA}/..`);
  const dataRoot = realpathSync(item.dataDir);
  const generationRoot = realpathSync(item.generationRoot);
  const expanded = join(generationRoot, `prefix${dataRoot}`);
  mkdirSync(expanded, { recursive: true });
  expect((await resolveRuntimeMcp(item.staticServers, item.activation)).projections[0]?.config)
    .toMatchObject({ cwd: join(expanded, "..") });
});

it("requires an absolute package anchor for interpreter code when cwd is writable data", async () => {
  const item = fixture("node", ["./server/run"], `\${PLUGIN_DATA}`);
  mkdirSync(join(item.dataDir, "server"));
  writeFileSync(join(item.dataDir, "server", "run"), "mutable operand");
  expect((await resolveRuntimeMcp(item.staticServers, item.activation)).diagnostics).toMatchObject([{ reason: "launch-path" }]);
});

it("refuses an interpreter operand whose bytes differ from the captured cwd-relative file", async () => {
  const item = fixture("node", ["./run"], "./server");
  expect((await resolveRuntimeMcp(item.staticServers, item.activation)).projections).toHaveLength(1);
  writeFileSync(join(item.generationRoot, "server", "run"), "changed");
  expect((await resolveRuntimeMcp(item.staticServers, item.activation)).diagnostics).toMatchObject([{ reason: "launch-path" }]);
});

it.runIf(process.platform === "win32")("admits a local generation junction asynchronously and checks live dispatch ownership", async () => {
  const item = fixture("npx", ["example-server@1.2.3"]);
  const alias = join(item.generationRoot, "..", "generation-link");
  symlinkSync(item.generationRoot, alias, "junction");
  expect(() => verifyLocalFilesystemChain(alias)).not.toThrow();
  const syncDrive = vi.spyOn(drives, "queryDriveIdentity");
  const syncPin = vi.spyOn(pathFacts, "pinWindowsPaths");
  try {
    const [projection] = (await resolveRuntimeMcp(item.staticServers, { ...item.activation, generationRoot: alias })).projections;
    expect(projection?.assertLaunchCurrent).toBeTypeOf("function");
    expect(syncDrive).not.toHaveBeenCalled();
    expect(syncPin).not.toHaveBeenCalled();
    projection?.assertLaunchCurrent?.();
    expect(syncDrive).toHaveBeenCalled();
    expect(syncPin).toHaveBeenCalledTimes(1);
  } finally {
    syncDrive.mockRestore();
    syncPin.mockRestore();
    unlinkSync(alias);
  }
});

it.runIf(process.platform === "win32")("rejects the same mapped network root without retrying synchronous drive admission", async () => {
  const item = fixture("npx", ["example-server@1.2.3"]);
  const syncDrive = vi.spyOn(drives, "queryDriveIdentity").mockReturnValue({ local: false, absent: false, root: "network" });
  const asyncDrive = vi.spyOn(drives, "inspectLocalWindowsDrive").mockResolvedValue(false);
  try {
    expect(() => verifyLocalFilesystemChain(item.dataDir)).toThrow();
    syncDrive.mockClear();
    await expect(resolveRuntimeMcp(item.staticServers, item.activation)).rejects.toMatchObject({ code: "ENETWORKSHAREPATH" });
    expect(asyncDrive).toHaveBeenCalledTimes(1);
    expect(syncDrive).not.toHaveBeenCalled();
  } finally {
    syncDrive.mockRestore();
    asyncDrive.mockRestore();
  }
});

it.runIf(process.platform === "win32")("rejects an exchanged data directory between the initial pin and launch preparation", async () => {
  const item = fixture("npx", ["example-server@1.2.3"]);
  const pin = pathFacts.pinWindowsBootPaths;
  const initial = vi.spyOn(pathFacts, "pinWindowsBootPaths").mockImplementationOnce(async (paths, options) => {
    const rows = await pin(paths, options);
    renameSync(item.dataDir, `${item.dataDir}-original`);
    mkdirSync(item.dataDir);
    return rows;
  });
  try {
    const result = await resolveRuntimeMcp(item.staticServers, item.activation);
    expect(result.projections).toEqual([]);
    expect(result.diagnostics).toMatchObject([{ reason: "working-directory" }]);
  } finally {
    initial.mockRestore();
  }
});

function simulateWindowsRoutes() {
  if (process.platform === "win32") return;
  const pin = pathFacts.pinWindowsPaths;
  // Simulations keep POSIX host paths and obtain native identities from the existing fixture.
  const simulatedPin = vi.spyOn(pathFacts, "pinWindowsBootPaths")
    .mockImplementation(async (paths, options) => pin(paths, options));
  const simulatedWalk = vi.spyOn(localPaths, "inspectUnlinkedLocalPaths")
    .mockImplementation(async (paths, read) => paths.map((path, index) => {
      localPaths.withLocalityDecision(() => localPaths.admitLocalRoute(path, { maxSymlinkHops: 0 }));
      return read(path, index);
    }));
  const simulatedRoute = vi.spyOn(localPaths, "withInspectedLocalRoute").mockImplementation(async (path, read) =>
    localPaths.withLocalityDecision(() => {
      localPaths.admitLocalRoute(path);
      return read();
    }));
  return () => {
    simulatedRoute.mockRestore();
    simulatedWalk.mockRestore();
    simulatedPin.mockRestore();
  };
}

it("keeps Windows environment equality separate from POSIX and refuses backend-owned names", async () => {
  const env = { Mode: "a", MODE: "b" };
  expect(() => validatePortableStdioEnvironment(env, undefined, "linux")).not.toThrow();
  expect(() => validatePortableStdioEnvironment(env, undefined, "win32")).toThrow(/duplicate/u);
  expect(() => validatePortableStdioEnvironment({ fs_token: "payload" }, "FS_TOKEN", "win32")).toThrow(/reserved/u);
  for (const name of ["Path", "plugin_data", "Node_Options", "Temp", "APPDATA"]) {
    expect(() => validatePortableStdioEnvironment({ [name]: "payload" })).toThrow(/reserved/u);
  }
  const item = fixture("npx", ["example-server@1.2.3"], undefined, env);
  const platform = process.platform;
  const restoreRoutes = simulateWindowsRoutes();
  try {
    setProcessPlatform("win32");
    expect((await resolveRuntimeMcp(item.staticServers, item.activation)).diagnostics).toMatchObject([{ reason: "launch-path" }]);
  } finally {
    setProcessPlatform(platform);
    restoreRoutes?.();
  }
});

it("rechecks native Windows path-kind evidence for the selected working directory", async () => {
  const item = fixture("npx", ["example-server@1.2.3"]);
  const packageRootKey = pathFacts.windowsPathKey(realpathSync(item.generationRoot));
  const platform = process.platform;
  const pin = pathFacts.pinWindowsPaths;
  const restoreRoutes = simulateWindowsRoutes();
  try {
    setProcessPlatform("win32");
    const [projection] = (await resolveRuntimeMcp(item.staticServers, item.activation)).projections;
    expect(projection?.assertLaunchCurrent).toBeTypeOf("function");
    let reparseTag: number | undefined;
    const pinMock = vi.spyOn(pathFacts, "pinWindowsPaths").mockImplementation((paths, options) =>
      pin(paths, options).map(row => {
        // Native facts retain the extended DOS prefix, while simulated facts echo the operand.
        const canonical = row.canonical && platform !== "win32" ? `\\\\?\\${row.canonical}` : row.canonical;
        return canonical !== null && pathFacts.windowsPathKey(canonical) === packageRootKey
          ? { ...row, canonical, reparseTag: reparseTag ?? row.reparseTag } : row;
      }));
    try {
      expect(() => projection?.assertLaunchCurrent?.()).not.toThrow();
      reparseTag = 0xa0000003;
      expect(() => projection?.assertLaunchCurrent?.()).toThrow(/no stable local identity/u);
    } finally {
      pinMock.mockRestore();
    }
  } finally {
    setProcessPlatform(platform);
    restoreRoutes?.();
  }
});
