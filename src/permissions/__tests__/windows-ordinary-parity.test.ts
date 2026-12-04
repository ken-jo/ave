import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { mxcPolicyModel } from "../../__tests__/support/mxc-policy-rows.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { pluginChildEntryPath } from "../../__tests__/support/plugin-child-entry.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import type { RunnableHook } from "../../hooks/script-hook-runner.js";
import type { ScriptHookStdin } from "../../hooks/script-hook-types.js";
import { runOneHookScript } from "../../hooks/script-hook-runner.js";
import { configureHostResources, getConfiguredHostResources } from "../../main/host-resources.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { McpClient } from "../../mcp/mcp-client.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "../../mcp/__tests__/test-helpers.js";
import { PluginMcpTrustStore, prepareBundledMcpProjection } from "../../mcp/plugin-mcp-projection.js";
import { userServerFingerprint } from "../../mcp/user-server-trust.js";
import { createOutOfProcessPluginFactory } from "../../plugins/isolation/out-of-process-plugin.js";
import { createNoopHostApiForTests } from "../../plugins/runtime.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ExtensionStartConsentRequiredError, listPendingExtensionStarts, settlePendingExtensionStarts } from "../extension-start-consent.js";
import { MxcCapabilityUnavailableError, MxcProcessCleanupError, MxcProcessContractError, MxcWritableDenyAncestorError } from "../mxc-extension-errors.js";
import { assertMxcNoWritableDenyAncestorExposure } from "../mxc-ranked-holder-filesystem.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetSandboxRequestedAtBootForTest,
  __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan,
  getWindowsSandboxSubstrate,
  setActiveSandboxCapability,
  setShellSandboxRequestedAtBoot,
  setWindowsSandboxSubstrate,
} from "../sandbox-capability.js";
import { registerMxcReleaseGateEvidence } from "../windows-extension-release-gate.js";
import { type MxcRankedPath, rankMxcFilesystem } from "../mxc-windows.js";

const observed = vi.hoisted(() => ({
  events: [] as string[], next: 0, fail: false, childEntry: undefined as string | undefined,
  holder: undefined as ((label: string) => unknown) | undefined,
  account: false,
  deferStart: false,
  onClose: undefined as ((scenario: string, number: number) => void) | undefined,
}));

vi.mock("../asrt-sandbox.js", async importActual => {
  const actual = await importActual<typeof import("../asrt-sandbox.js")>();
  return {
    ...actual,
    isPluginWorkerConfinementActive: () => observed.account || actual.isPluginWorkerConfinementActive(),
    isWindowsUserHookAccountRouteActive: () => getWindowsSandboxSubstrate()?.srtWinReady === true,
    assertExtensionStartAllowed: (options: Parameters<typeof actual.assertExtensionStartAllowed>[0]) => {
      if (observed.deferStart) throw new ExtensionStartConsentRequiredError("no-backend");
      actual.assertExtensionStartAllowed(options);
    },
    probeExtensionStart: (holder: Parameters<typeof actual.probeExtensionStart>[0]) =>
      observed.holder ? "confined" : actual.probeExtensionStart(holder),
  };
});

vi.mock("../../sandbox/wrap-bundled-command.js", async importActual => {
  const actual = await importActual<typeof import("../../sandbox/wrap-bundled-command.js")>();
  return {
    ...actual,
    isMxcExtensionBackendSelected: () => observed.holder !== undefined || actual.isMxcExtensionBackendSelected(),
    spawnMxcBundledHolder: (input: Parameters<typeof actual.spawnMxcBundledHolder>[0]) =>
      observed.holder !== undefined ? observed.holder(input.label) : actual.spawnMxcBundledHolder(input),
    spawnWindowsBundledProcess: (input: Parameters<typeof actual.spawnWindowsBundledProcess>[0]) => {
      if (observed.account && input.egressOwner.role === "mcp-server") {
        const child = makeFixtureTarget("account", "parity-mcp");
        return { child, stdin: child.stdin, stdout: child.stdout, releaseHold: () => observed.events.push("release account hold") };
      }
      observed.events.push("account launch");
      throw new Error("fixture account launch");
    },
  };
});

vi.mock("node:child_process", async importActual => {
  const actual = await importActual<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...parameters: Parameters<typeof actual.spawn>) => {
      const argv = parameters[1];
      const scenario = Array.isArray(argv) ? argv[0] : undefined;
      if (observed.childEntry !== undefined && scenario === observed.childEntry) {
        observed.next += 1;
        observed.events.push("create legacy plugin child");
        const child = actual.spawn(...parameters);
        child.once("close", () => observed.events.push("close plugin child"));
        return child;
      }
      if (scenario !== "parity-mcp" && scenario !== "parity-hook") return actual.spawn(...parameters);
      return makeFixtureTarget("legacy", scenario);
    },
  };
});

function makeFixtureTarget(route: "legacy" | "mxc" | "account", scenario: string) {
      const number = ++observed.next;
      observed.events.push(`create ${route} ${scenario} ${number}`);
      const child = Object.assign(new EventEmitter(), {
        pid: 30000 + number,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null as number | null, signalCode: null,
        kill() { close(0); return true; },
      });
      function close(code: number) {
        if (child.exitCode !== null) return;
        child.exitCode = code;
        observed.onClose?.(scenario, number);
        observed.events.push(`close ${scenario} ${number}`);
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", code, null);
        child.emit("close", code, null);
      }
      if (observed.fail) queueMicrotask(() => close(1));
      else if (scenario === "parity-hook") child.stdin.on("end", () => {
        child.stdout.write('{"action":"allow","reason":"fixture"}');
        close(0);
      }).resume();
      else {
        let pending = "";
        child.stdin.on("data", (data: Buffer) => {
          pending += data.toString("utf8");
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            const request = JSON.parse(line) as { method: string; id?: number };
            if (request.id === undefined) continue;
            const reply = request.method === "initialize"
              ? { result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "parity", version: "1" } } }
              : request.method === "tools/list"
                ? { result: { tools: [{ name: `tool_${number}`, inputSchema: { type: "object" } }] } }
                : { error: { code: -32601, message: "Method not found" } };
            child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply })}\n`);
          }
        });
      }
      return child;
}

function errorIdentity(error: unknown) {
  if (!(error instanceof Error)) throw error;
  return { name: error.name, code: "code" in error ? error.code : null };
}

const payload: ScriptHookStdin = {
  hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: {},
  sessionId: "parity", trustOrigin: "user-keyboard",
};

describe.runIf(process.platform === "win32")("ordinary Windows trace at b06e62407", () => {
  beforeEach(() => {
    observed.events.length = 0;
    observed.next = 0;
    observed.fail = false;
    observed.childEntry = undefined;
    observed.holder = undefined;
    observed.account = false;
    observed.deferStart = false;
    observed.onClose = undefined;
  });

  it.each(["direct child", "nested product deny", "configured overlap", "second deeper deny"] as const)(
    "ordinary MXC deny ranking and provenance for %s",
    async scenario => {
      const root = mkdtempSync(join(tmpdir(), "ave-parity-rank-"));
      const nested = join(root, ".ave");
      const first = scenario === "direct child" || scenario === "second deeper deny"
        ? join(root, "direct") : join(nested, "commands");
      const denied = scenario === "second deeper deny" ? [first, join(nested, "commands")] : [first];
      mkdirSync(nested);
      const tag = (path: string) => path.replace(root, "<root>");
      let paths: readonly MxcRankedPath[] = [];
      const resources = getConfiguredHostResources();
      configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      try {
        const grants = rankMxcFilesystem(mxcPolicyModel({
          allowRead: [], allowWrite: [root], denyRead: [],
          denyWrite: scenario === "configured overlap" ? denied : [], requiredWriteDenies: denied, protectedFloor: [],
        }), ranked => { paths = ranked; });
        let result: object = { admitted: true };
        try {
          assertMxcNoWritableDenyAncestorExposure(grants);
        } catch (error) {
          result = error instanceof MxcWritableDenyAncestorError
            ? { ...errorIdentity(error), denied: tag(error.denied), grant: tag(error.grant) }
            : errorIdentity(error);
        }
        const origins = paths.filter(({ obligation }) => obligation.polarity.effect === "deny")
          .map(({ path, obligation }) => ({ path: tag(path), source: obligation.origin.source, kind: obligation.origin.kind }));
        expect({ result, origins, denied: grants.denied.map(tag) }).toMatchSnapshot();
      } finally {
        if (resources) configureHostResources(resources);
        await cleanupTmpDir(root);
      }
    },
  );

  it.each(["user-stdio-reconnect", "user-stdio-start-failure"])("%s", async scenario => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const config = { id: "parity", transport: "stdio" as const, command: process.execPath, args: ["parity-mcp"] };
    const registry = new ToolRegistry();
    const manager = new McpManager(new McpGovernance(join(root, "policy.json")), registry,
      unusedNetworkFetch, join(root, "servers.json"), undefined, undefined,
      { getSecret: async () => userServerFingerprint(config), setSecret: async () => {}, deleteSecret: async () => {} });
    const publish = () => observed.events.push(`published ${registry.listAll().map(tool => tool.name).sort().join(",")}`);
    let error: ReturnType<typeof errorIdentity> | undefined;
    try {
      observed.fail = scenario === "user-stdio-start-failure";
      try {
        await manager.connectServer({ ...config, args: [...config.args] });
        publish();
        await manager.connectServer({ ...config, args: [...config.args] }, { force: true });
      } catch (cause) { error = errorIdentity(cause); }
      publish();
    } finally {
      await manager.disconnectAll();
      await cleanupTmpDir(root);
    }
    expect({ route: "legacy", creates: observed.next, events: observed.events, error }).toMatchSnapshot();
  });

  it.each(["ready", "handshake failure"] as const)("user stdio account route with %s", async outcome => {
    const command = process.execPath;
    const id = "parity-account";
    const registry = new ToolRegistry();
    const client = new McpClient({ id, transport: "stdio", command, args: ["parity-mcp"] },
      governanceWithPolicy(buildPolicy([stdioApproval(id, command)])), registry, unusedNetworkFetch);
    observed.account = true;
    observed.fail = outcome === "handshake failure";
    let failure: object | undefined;
    let tools: string[] = [];
    try {
      await client.connect();
      tools = registry.listAll().map(tool => tool.name).sort();
    } catch (error) {
      failure = errorIdentity(error);
    } finally {
      await client.disconnect();
    }
    expect({ failure, tools, creates: observed.next, events: observed.events }).toMatchSnapshot();
  });

  it("MXC lost release quarantines only its runtime ID", async () => {
    const registry = new ToolRegistry();
    const command = process.execPath;
    const current = "parity-mxc-before-release";
    const successor = "parity-mxc-new-runtime";
    const client = (id: string) => new McpClient({ id, transport: "stdio", command, args: ["parity-mcp"] },
      governanceWithPolicy(buildPolicy([stdioApproval(id, command)])), registry, unusedNetworkFetch);
    observed.holder = label => {
      const child = makeFixtureTarget("mxc", label);
      const completion = new Promise(resolve => child.once("close", exitCode => resolve({ exitCode, timedOut: false })));
      return {
        confinement: "windows-mxc", process: { ...child, completion },
        release: async () => {
          observed.events.push(`release ${label}`);
          child.kill();
          if (label === `mcp:${current}`) throw new MxcProcessCleanupError("Fixture termination was unverified");
        },
      };
    };
    const first = client(current);
    const next = client(successor);
    const readTools = () => registry.listAll().map(tool => tool.name).sort();
    const start = async (candidate: McpClient) => {
      try {
        await candidate.connect();
        return { tools: readTools() };
      } catch (error) {
        return { error: errorIdentity(error), tools: readTools() };
      }
    };
    const firstStart = await start(first);
    let afterRelease: unknown;
    let sameId: unknown;
    let newId: unknown;
    try {
      await first.disconnect();
      afterRelease = { quarantined: first.getState().containedQuarantined, tools: readTools() };
      sameId = await start(first);
      newId = await start(next);
    } finally {
      await next.disconnect();
      observed.holder = undefined;
    }
    expect({ firstStart, afterRelease, sameId, newId, creates: observed.next, events: observed.events }).toMatchSnapshot();
  });

  it.each(["missing supervisor", "obstructed supervisor state"] as const)("ordinary MCP MXC reports %s", async scenario => {
    const command = process.execPath;
    const id = `parity-${scenario.replaceAll(" ", "-")}`;
    const registry = new ToolRegistry();
    const client = new McpClient({ id, transport: "stdio", command, args: ["parity-mcp"] },
      governanceWithPolicy(buildPolicy([stdioApproval(id, command)])), registry, unusedNetworkFetch);
    observed.holder = label => {
      observed.events.push(`prepare ${label}`);
      if (scenario === "missing supervisor") throw new MxcCapabilityUnavailableError("Native extension supervisor is unavailable");
      throw new MxcProcessContractError("Native extension supervisor state path is not a directory");
    };
    let failure: object | undefined;
    try {
      await client.connect();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      failure = { ...errorIdentity(error), message: error.message };
    } finally {
      await client.disconnect();
    }
    expect({ failure, creates: observed.next, tools: registry.listAll().map(tool => tool.name), events: observed.events }).toMatchSnapshot();
  });

  it("ordinary MCP waits for the MXC holder after startup cancellation", async () => {
    const command = process.execPath;
    const id = "parity-mxc-startup-cancellation";
    const registry = new ToolRegistry();
    const client = new McpClient({ id, transport: "stdio", command, args: ["parity-mcp"] },
      governanceWithPolicy(buildPolicy([stdioApproval(id, command)])), registry, unusedNetworkFetch);
    const ready = deferred<void>();
    const releaseStarted = deferred<void>();
    const release = deferred<void>();
    const controller = new AbortController();
    observed.holder = label => {
      const child = makeFixtureTarget("mxc", label);
      child.stdin.removeAllListeners("data");
      child.stdin.once("data", () => ready.resolve());
      const completion = new Promise(resolve => child.once("close", exitCode => resolve({ exitCode, timedOut: false })));
      return {
        confinement: "windows-mxc", process: { ...child, completion },
        release: async () => {
          observed.events.push("release started");
          releaseStarted.resolve();
          await release.promise;
          child.kill();
          observed.events.push("release completed");
        },
      };
    };
    let settled = false;
    const connecting = client.connect(controller.signal).catch(errorIdentity).finally(() => { settled = true; });
    try {
      await Promise.race([ready.promise, connecting]);
      controller.abort(new Error("Fixture cancelled startup"));
      await Promise.race([releaseStarted.promise, connecting]);
      const settledBeforeRelease = settled;
      release.resolve();
      const failure = await connecting;
      expect({ failure, settledBeforeRelease, creates: observed.next,
        tools: registry.listAll().map(tool => tool.name), events: observed.events }).toMatchSnapshot();
    } finally {
      release.resolve();
      await client.disconnect();
    }
  });

  it("user-stdio-deferred-reconnect-MXC", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const config = { id: "parity-deferred", transport: "stdio" as const, command: process.execPath, args: ["parity-mcp"] };
    const registry = new ToolRegistry();
    const manager = new McpManager(new McpGovernance(join(root, "policy.json")), registry, unusedNetworkFetch,
      join(root, "servers.json"), undefined, undefined,
      { getSecret: async () => userServerFingerprint(config), setSecret: async () => {}, deleteSecret: async () => {} });
    const publish = (stage: string) => observed.events.push(`${stage} ${registry.listAll().map(tool => tool.name).sort().join(",")}`);
    observed.onClose = (_scenario, number) => { if (number === 1) publish("at incumbent close"); };
    let refusal: ReturnType<typeof errorIdentity> | undefined;
    try {
      await manager.connectServer(config);
      publish("incumbent");
      observed.deferStart = true;
      try { await manager.connectServer(config, { force: true }); } catch (error) { refusal = errorIdentity(error); }
      observed.deferStart = false;
      publish("deferred");
      observed.holder = label => {
        publish("at candidate create");
        const child = makeFixtureTarget("mxc", label);
        const completion = new Promise(resolve => child.once("close", exitCode => resolve({ exitCode, timedOut: false })));
        return {
          confinement: "windows-mxc", process: { ...child, completion },
          release: async () => { observed.events.push(`release ${label}`); child.kill(); },
        };
      };
      const pendingBefore = listPendingExtensionStarts().map(({ key }) => key);
      await settlePendingExtensionStarts({ sessionId: "parity", attended: true });
      publish("resumed");
      const pendingAfter = listPendingExtensionStarts().map(({ key }) => key);
      await manager.disconnectAll();
      expect({ refusal, pendingBefore, pendingAfter, creates: observed.next, events: observed.events }).toMatchSnapshot();
    } finally {
      observed.deferStart = false;
      await manager.disconnectAll();
      await cleanupTmpDir(root);
    }
  });

  it("bundled-stdio-deferred-reconnect-MXC", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const registry = new ToolRegistry();
    const manager = new McpManager(new McpGovernance(join(root, "policy.json")), registry,
      unusedNetworkFetch, join(root, "servers.json"));
    const trust = new PluginMcpTrustStore(join(root, "trust.json"));
    const owner = { pluginId: "local-agent-plugin/parity", generationId: "first" };
    const projection = prepareBundledMcpProjection({
      ...owner, pluginVersion: "1.0.0", activationId: owner.generationId, localId: "fixture", fingerprint: "b".repeat(64),
      localExecution: {
        sourceId: "parity-local", receiptScope: { child: "fixture", physicalPath: root },
        signal: new AbortController().signal, launchReason: "reload", source: "linked", scope: "profile",
        refreshPolicy: async () => {}, isCurrent: () => true, assertStart: () => {},
        assertReconnect: () => {}, componentDir: () => root,
      },
    }, { transport: "stdio", command: process.execPath, args: ["parity-mcp"] }, "d".repeat(64));
    const publish = (stage: string) => observed.events.push(`${stage} ${registry.listAll().map(tool => tool.name).sort().join(",")}`);
    const retry = async (): Promise<boolean> => {
      await manager.reconnectLocalBundledServer(projection, trust, retry);
      return true;
    };
    observed.onClose = (_scenario, number) => { if (number === 1) publish("at incumbent close"); };
    trust.approve(projection);
    try {
      manager.publishBundledGeneration(await manager.prepareBundledGeneration(owner, [projection], trust));
      publish("incumbent");
      observed.deferStart = true;
      await retry();
      const pendingBefore = listPendingExtensionStarts().map(({ key }) => key);
      observed.deferStart = false;
      publish("deferred");
      observed.holder = label => {
        publish("at candidate create");
        const child = makeFixtureTarget("mxc", label);
        const completion = new Promise(resolve => child.once("close", exitCode => resolve({ exitCode, timedOut: false })));
        return {
          confinement: "windows-mxc", process: { ...child, completion },
          release: async () => { observed.events.push(`release ${label}`); child.kill(); },
        };
      };
      await settlePendingExtensionStarts({ sessionId: "parity", attended: true });
      publish("resumed");
      const pendingAfter = listPendingExtensionStarts().map(({ key }) => key);
      await manager.disconnectBundledGeneration(owner.pluginId, owner.generationId);
      expect({ pendingBefore, pendingAfter, creates: observed.next, events: observed.events }).toMatchSnapshot();
    } finally {
      observed.deferStart = false;
      await manager.disconnectBundledGeneration(owner.pluginId, owner.generationId);
      await cleanupTmpDir(root);
    }
  });

  it.each(["bundled-stdio-replacement", "bundled-stdio-start-failure"])("%s", async scenario => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const registry = new ToolRegistry();
    const manager = new McpManager(new McpGovernance(join(root, "policy.json")), registry,
      unusedNetworkFetch, join(root, "servers.json"));
    const trust = new PluginMcpTrustStore(join(root, "trust.json"));
    const pluginId = "parity-bundle";
    const projection = (activationId: string) => prepareBundledMcpProjection({
      pluginId, pluginVersion: "1.0.0", generationId: "a".repeat(64), activationId,
      localId: "fixture", fingerprint: "b".repeat(64),
    }, { transport: "stdio", command: process.execPath, args: ["parity-mcp"] }, "d".repeat(64));
    const tools = () => registry.listAll().map(tool => tool.name).sort();
    const activate = async (activationId: string) => {
      const candidate = projection(activationId);
      trust.approve(candidate);
      const prepared = await manager.prepareBundledGeneration({ pluginId, generationId: activationId }, [candidate], trust);
      observed.events.push(`prepared ${tools().join(",")}`);
      manager.publishBundledGeneration(prepared);
      observed.events.push(`published ${tools().join(",")}`);
      return {
        servers: prepared.records.length,
        degraded: prepared.degraded.map(({ code, retryable }) => ({ code, retryable })),
      };
    };
    const outcomes = [];
    try {
      observed.fail = scenario === "bundled-stdio-start-failure";
      outcomes.push(await activate("first"));
      if (!observed.fail) {
        outcomes.push(await activate("second"));
        await manager.disconnectBundledGeneration(pluginId, "first");
        observed.events.push(`retired ${tools().join(",")}`);
      }
    } finally {
      await manager.disconnectBundledGeneration(pluginId, "second");
      await manager.disconnectBundledGeneration(pluginId, "first");
      await cleanupTmpDir(root);
    }
    expect({ creates: observed.next, events: observed.events, outcomes }).toMatchSnapshot();
  });

  it.each(["user-command-hook", "plugin-command-hook"])("%s", async scenario => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const hook: RunnableHook = {
      id: scenario, hookType: "pre", command: [process.execPath, "parity-hook"],
      configDir: root, hookPath: process.execPath, source: "config",
      ...(scenario === "plugin-command-hook" ? { pluginOwner: {
        pluginId: "parity", pluginVersion: "1", activationId: "first", generationId: "generation",
        localId: "pre", fingerprint: "fixture",
      }} : {}),
    };
    try {
      const { decision, reason } = await runOneHookScript(hook, payload, { cwd: root });
      expect({ route: "legacy", creates: observed.next, events: observed.events, decision, reason }).toMatchSnapshot();
    } finally {
      await cleanupTmpDir(root);
    }
  });

  it.each([false, true].flatMap(provisioned =>
    (["missing", "refused"] as const).map(record => ({ provisioned, record })),
  ))("user-shell-hook account=$provisioned record=$record", async ({ provisioned, record }) => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const unregister = record === "refused" ? registerMxcReleaseGateEvidence({
      ownProxySucceeded: true, otherListenerRefused: true, directEgressRefused: true,
      forgedLabelsAttributed: true, noWorkerPort: true, reparseSubstitutionRefused: false,
    }) : undefined;
    try {
      const { substrate } = planWindowsSandbox({
        shellRequested: true, workerRequested: true, srtWinReady: provisioned,
        windowsBuild: null, mxc: { state: "available" },
      });
      setShellSandboxRequestedAtBoot(true);
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      const plan = getHostShellExecutionPlan();
      const hook: RunnableHook = {
        id: "user-shell-parity", hookType: "pre", command: ["powershell.exe", "-File", join(root, "check.ps1")],
        configDir: root, hookPath: join(root, "check.ps1"), source: "config",
      };
      const { decision, reason } = await runOneHookScript(hook, payload, {
        cwd: root, authorizeCommand: async () => ({ decision: "allow", reason: "fixture", plan }),
      });
      expect({ decision, reason, events: observed.events, creates: observed.next }).toMatchSnapshot();
    } finally {
      unregister?.();
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      await cleanupTmpDir(root);
    }
  });

  it.each(["entry", "process", "process with holder"] as const)("plugin-child %s", async kind => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const pluginId = "parity-child";
    const entryPath = join(root, "plugin.mjs");
    const data = join(root, "data");
    const manifest = {
      id: pluginId, name: pluginId, version: "1.0.0", entry: "plugin.mjs", description: "Parity fixture",
      requires: { hostProtocol: "5" }, tools: [],
    };
    const runtimeEntry = pluginChildEntryPath();
    const factory = createOutOfProcessPluginFactory({
      manifest, childEntryPath: runtimeEntry,
      launch: kind === "entry" ? { kind: "entry", entryPath } : { kind: "process" },
      ...(kind === "process with holder" ? {
        prepareMxcChild: async () => {
          observed.events.push("prepare holder");
          throw new Error("Unexpected holder preparation");
        },
        registerSandboxEnvelope: () => ({ assertCurrent() {}, dispose() {}, quarantine() {}, terminating() {} }),
      } : {}),
    });
    observed.childEntry = runtimeEntry;
    let failure: ReturnType<typeof errorIdentity> | undefined;
    try {
      mkdirSync(data);
      mkdirSync(join(root, "storage"));
      writeFileSync(entryPath, "export default async () => ({ handlers: {} });");
      const instance = await factory({
        pluginId, pluginRoot: root, hostRoot: root, pluginDataDir: data, pluginSocketDir: join(data, "sockets"),
        userHome: root, aveHome: root, config: {}, hostApi: createNoopHostApiForTests(pluginId, manifest, data),
      });
      try {
        observed.events.push("connected");
      } finally {
        await instance.stop?.();
        observed.events.push("retired");
      }
    } catch (error) {
      failure = errorIdentity(error);
    } finally {
      await cleanupTmpDir(root);
    }
    expect({ creates: observed.next, events: observed.events, failure }).toMatchSnapshot();
  });
});
