import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { mxcPolicyModel } from "../../__tests__/support/mxc-policy-rows.js";
import { nativePluginLaunch } from "../../__tests__/support/mxc-plugin-launch.js";
import { SYNTHETIC_MXC_STAGING_PARENT } from "../../__tests__/support/mxc-staging-parent.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { pluginChildEntryPath } from "../../__tests__/support/plugin-child-entry.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import type { RunnableHook } from "../../hooks/script-hook-runner.js";
import type { ScriptHookStdin } from "../../hooks/script-hook-types.js";
import { runOneHookScript } from "../../hooks/script-hook-runner.js";
import { configureHostResources, getConfiguredHostResources } from "../../main/host-resources.js";
import type { ChildProcess } from "node:child_process";
import { McpManager } from "../../mcp/mcp-manager.js";
import { McpClient } from "../../mcp/mcp-client.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "../../mcp/__tests__/test-helpers.js";
import { PluginMcpTrustStore, prepareBundledMcpProjection } from "../../mcp/plugin-mcp-projection.js";
import { userServerFingerprint } from "../../mcp/user-server-trust.js";
import { acceptHostOverLoopback, relayStdioOverLoopback } from "../../plugins/isolation/child-loopback-link.js";
import { createOutOfProcessPluginFactory } from "../../plugins/isolation/out-of-process-plugin.js";
import { createNoopHostApiForTests } from "../../plugins/runtime.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { ToolRegistry } from "../../tools/registry.js";
import { buildSafeChildEnv } from "../../tools/safe-env.js";
import { spawnMxcConfinedChild } from "../confined-child.js";
import { ExtensionStartConsentRequiredError, listPendingExtensionStarts, settlePendingExtensionStarts } from "../extension-start-consent.js";
import { MxcCapabilityUnavailableError, MxcProcessCleanupError, MxcWritableDenyAncestorError } from "../mxc-extension-errors.js";
import { mxcSupervisorEnvironment } from "../mxc-extension-process.js";
import { mxcRequestDigest } from "../mxc-extension-protocol.js";
import { registerMxcHolderLifetime } from "../mxc-holder-lifetime.js";
import { assertMxcNoWritableDenyAncestorExposure } from "../mxc-ranked-holder-filesystem.js";
import { bootstrapMxcSupervisor } from "../mxc-supervisor-bootstrap.js";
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

const fixtureExecutable = () => process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;

const observed = vi.hoisted(() => ({
  events: [] as string[], next: 0, fail: false, childEntry: undefined as string | undefined,
  holder: undefined as ((label: string) => unknown) | undefined,
  account: false,
  childRoute: undefined as "account" | "mxc" | undefined,
  rankRoot: undefined as string | undefined,
  positiveMxc: false,
  mxcMcp: false,
  accountWrapper: undefined as (() => unknown) | undefined,
  supervisorMissing: false,
  deferStart: false,
  hookEnv: undefined as NodeJS.ProcessEnv | undefined,
  stopHooks: new WeakMap<object, () => void>(),
  hookFault: undefined as "cancel" | "timeout" | "stdin" | "invalidate" | undefined,
  hookDidCreate: undefined as (() => void) | undefined,
  onClose: undefined as ((scenario: string, number: number) => void) | undefined,
}));

vi.mock("../../main/managed-child-processes.js", async importActual => {
  const actual = await importActual<typeof import("../../main/managed-child-processes.js")>();
  return { ...actual, forceKillManagedChildProcess: (child: ChildProcess, reason: string) => {
    const stop = observed.stopHooks.get(child);
    if (!stop) return actual.forceKillManagedChildProcess(child, reason);
    observed.events.push(`stop: ${reason}`);
    stop();
  } };
});

vi.mock("node:fs", async importActual => {
  const actual = await importActual<typeof import("node:fs")>();
  return { ...actual, statSync: (...args: Parameters<typeof actual.statSync>) => {
    if (observed.rankRoot && !observed.supervisorMissing && typeof args[0] === "string") {
      if (args[0].endsWith("mxc-extension-supervisor.js")) return { isFile: () => true };
      if (args[0].endsWith(join("app.asar.unpacked", "node_modules"))) return { isDirectory: () => true };
    }
    return actual.statSync(...args);
  } };
});

vi.mock("../mxc-runtime-root.js", async importActual => {
  const actual = await importActual<typeof import("../mxc-runtime-root.js")>();
  return {
    ...actual,
    mxcStagingParent: () => observed.rankRoot ? join(observed.rankRoot, "staging") : SYNTHETIC_MXC_STAGING_PARENT,
    requireMxcContainerStartRoot: () => observed.rankRoot ? join(observed.rankRoot, "runtime") : actual.requireMxcContainerStartRoot(),
  };
});

vi.mock("../egress-host-listener.js", async importActual => {
  const actual = await importActual<typeof import("../egress-host-listener.js")>();
  return { ...actual, openMxcEgressLease: (...args: Parameters<typeof actual.openMxcEgressLease>) => {
    if (observed.positiveMxc) {
      observed.events.push("open lease");
      return { url: "http://127.0.0.1:43210", close: async () => { observed.events.push("close lease"); } };
    }
    if (observed.rankRoot) throw new Error("Ranked refusal reached the egress allocation boundary");
    return actual.openMxcEgressLease(...args);
  } };
});

vi.mock("../mxc-extension-process.js", async importActual => {
  const actual = await importActual<typeof import("../mxc-extension-process.js")>();
  return { ...actual, spawnMxcExtensionProcess: async (...args: Parameters<typeof actual.spawnMxcExtensionProcess>) => {
    if (!observed.positiveMxc) return actual.spawnMxcExtensionProcess(...args);
    const [request, options] = args;
    options.beforeSupervisor();
    observed.events.push("prepare supervisor");
    const root = observed.rankRoot;
    const footprint = options.paths.map(path => root && path.toLowerCase().startsWith(root.toLowerCase())
      ? `<root>${path.slice(root.length).replace(/\b[0-9a-f]{32}\b/giu, "<staging>")}` : "<runtime>");
    observed.events.push(`footprint ${footprint.join(",")}`);
    const target = observed.mxcMcp ? makeFixtureTarget("mxc", "parity-mcp", false) : undefined;
    const completion = new Promise<{ exitCode: number; timedOut: boolean }>(resolve => {
      target?.once("close", exitCode => resolve({ exitCode: exitCode ?? -1, timedOut: false }));
    });
    const process = {
      id: 1, stdin: target?.stdin ?? new PassThrough(), stdout: target?.stdout ?? new PassThrough(), stderr: target?.stderr ?? new PassThrough(),
      completion,
      diagnostics: { nodeVersion: "fixture", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "fixture" },
      fenceInput() {},
      startEvidence: {
        requestDigest: mxcRequestDigest(request),
        evidence: { installedPayloadVerified: true, baseContainerReady: true, exactRequestAccepted: true,
          uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true },
      },
      dispose: async () => { observed.events.push("dispose holder"); target?.kill(); },
    };
    options.onOwned?.(process);
    options.beforeSpawn();
    if (target) observed.next += 1;
    observed.events.push("create target");
    return process;
  } };
});

vi.mock("../windows-acl-grant-holder.js", async importActual => {
  const actual = await importActual<typeof import("../windows-acl-grant-holder.js")>();
  return {
    ...actual,
    assertWindowsPluginGrantRequests: (...args: Parameters<typeof actual.assertWindowsPluginGrantRequests>) => {
      if (observed.childRoute !== "account") actual.assertWindowsPluginGrantRequests(...args);
    },
    holdWindowsFilesystemGrant: async (input: Parameters<typeof actual.holdWindowsFilesystemGrant>[0]) => {
      if (observed.childRoute !== "account" && !observed.accountWrapper) throw new Error("Unexpected fixture grant");
      input.assertStillValid?.();
      observed.events.push("hold account grant");
      let released = false;
      return { assertAlive() {}, onLost() {}, release() {
        if (!released) observed.events.push("release account grant");
        released = true;
      } };
    },
  };
});

vi.mock("../srt-win-integrity.js", async importActual => {
  const actual = await importActual<typeof import("../srt-win-integrity.js")>();
  return { ...actual, assertSrtWinSpawnIntegrity: (executable: string) => {
    if (!observed.accountWrapper) actual.assertSrtWinSpawnIntegrity(executable);
  } };
});

vi.mock("../confined-child.js", async importActual => {
  const actual = await importActual<typeof import("../confined-child.js")>();
  const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawnConfinedChild: async (input: Parameters<typeof actual.spawnConfinedChild>[0]) => {
      if (observed.childRoute !== "account") return actual.spawnConfinedChild(input);
      input.assertStillValid?.();
      const create = () => {
        observed.next += 1;
        observed.events.push("create account plugin child");
        return spawn(input.command, input.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      };
      // Older inputs do not carry an attempt. Exercise the current owner when it is supplied.
      const attempt = (input as typeof input & { windowsAttempt?: {
        createChild(route: "account", callback: typeof create): ReturnType<typeof create>;
      } }).windowsAttempt;
      const child = attempt ? attempt.createChild("account", create) : create();
      child.once("close", () => observed.events.push("close plugin child"));
      return { child, confinement: "windows-srt" };
    },
    spawnMxcConfinedChild: async (input: Parameters<typeof actual.spawnMxcConfinedChild>[0]) => {
      if (observed.childRoute !== "mxc") return actual.spawnMxcConfinedChild(input);
      input.assertStillValid?.();
      observed.next += 1;
      observed.events.push("create mxc plugin child");
      const child = spawn(input.command, input.args, { stdio: "pipe", windowsHide: true });
      const completion = new Promise<{ exitCode: number | null; timedOut: boolean }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", exitCode => {
          observed.events.push("close plugin child");
          resolve({ exitCode, timedOut: false });
        });
      });
      const dispose = async () => { child.kill(); await completion; };
      return { confinement: "windows-mxc", process: { id: child.pid, stdin: child.stdin, stdout: child.stdout,
        stderr: child.stderr, completion, dispose }, release: async () => { observed.events.push("release mxc holder"); } };
    },
  };
});

vi.mock("../asrt-sandbox.js", async importActual => {
  const actual = await importActual<typeof import("../asrt-sandbox.js")>();
  return {
    ...actual,
    isPluginWorkerConfinementActive: () => observed.account || actual.isPluginWorkerConfinementActive(),
    wrapWorkerCommand: (...args: Parameters<typeof actual.wrapWorkerCommand>) => observed.accountWrapper
      ? Promise.resolve({ argv: [process.execPath, "parity-account-wrapper"] }) : actual.wrapWorkerCommand(...args),
    isWindowsUserHookAccountRouteActive: () => getWindowsSandboxSubstrate()?.srtWinReady === true,
    assertExtensionStartAllowed: (options: Parameters<typeof actual.assertExtensionStartAllowed>[0]) => {
      if (observed.deferStart) throw new ExtensionStartConsentRequiredError("no-backend");
      actual.assertExtensionStartAllowed(options);
    },
    probeExtensionStart: (holder: Parameters<typeof actual.probeExtensionStart>[0]) =>
      observed.holder ? "confined" : actual.probeExtensionStart(holder),
    admitMxcExtensionFilesystem: (...args: Parameters<typeof actual.admitMxcExtensionFilesystem>) => {
      if (!observed.rankRoot) return actual.admitMxcExtensionFilesystem(...args);
      const root = observed.rankRoot;
      return {
        model: mxcPolicyModel({ allowRead: observed.positiveMxc ? [dirname(fixtureExecutable())] : [],
          allowWrite: observed.positiveMxc ? args[0].allowWrite ?? [] : [join(root, "project")],
          denyRead: [], denyWrite: [], requiredWriteDenies: observed.positiveMxc ? [] : [join(root, "project", ".ave", "commands")], protectedFloor: [] }),
        configuredWriteDenies: [], assertStillValid() {},
      };
    },
  };
});

vi.mock("../../sandbox/wrap-bundled-command.js", async importActual => {
  const actual = await importActual<typeof import("../../sandbox/wrap-bundled-command.js")>();
  return {
    ...actual,
    isMxcExtensionBackendSelected: () => observed.holder !== undefined || actual.isMxcExtensionBackendSelected(),
    spawnMxcBundledHolder: async (input: Parameters<typeof actual.spawnMxcBundledHolder>[0]) => {
      if (observed.positiveMxc) return actual.spawnMxcBundledHolder(input);
      if (observed.rankRoot) {
        const { spawnMxcConfinedChild } = await import("../confined-child.js");
        const root = observed.rankRoot;
        const launch = nativePluginLaunch({}, join(root, "staging"));
        return spawnMxcConfinedChild({
          ...input, ...launch, cwd: join(root, "project"), holder: {}, allowWrite: [join(root, "project")],
          filesystemOwnership: { ...launch.filesystemOwnership, writeRoots: [join(root, "project"), ...launch.filesystemOwnership.writeRoots] },
        });
      }
      if (input.egressOwner.role === "hook") observed.hookEnv = input.baseEnv;
      return observed.holder !== undefined ? observed.holder(input.label) : actual.spawnMxcBundledHolder(input);
    },
    spawnWindowsBundledProcess: (input: Parameters<typeof actual.spawnWindowsBundledProcess>[0]) => {
      if (observed.account && (input.egressOwner.role === "mcp-server" || input.egressOwner.role === "hook")) {
        if (input.egressOwner.role === "hook") observed.hookEnv = input.baseEnv;
        const child = makeFixtureTarget("account", input.egressOwner.role === "hook" ? "parity-hook" : "parity-mcp");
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
      if (scenario === "parity-account-wrapper") return observed.accountWrapper?.();
      if (observed.childEntry !== undefined && scenario === observed.childEntry) {
        observed.next += 1;
        observed.events.push("create legacy plugin child");
        const child = actual.spawn(...parameters);
        child.once("close", () => observed.events.push("close plugin child"));
        return child;
      }
      if (scenario !== "parity-mcp" && scenario !== "parity-hook") return actual.spawn(...parameters);
      const options = parameters[2];
      if (scenario === "parity-hook" && options && "env" in options) observed.hookEnv = options.env;
      return makeFixtureTarget("legacy", scenario);
    },
  };
});

function makeFixtureTarget(route: "legacy" | "mxc" | "account", scenario: string, recordCreate = true) {
      const number = observed.next + 1;
      if (recordCreate) {
        observed.next = number;
        observed.events.push(`create ${route} ${scenario} ${number}`);
      }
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
      if (scenario === "parity-hook" && observed.hookFault) {
        observed.stopHooks.set(child, () => queueMicrotask(() => close(1)));
        if (observed.hookFault === "stdin") child.stdin.write = () => { throw new Error("Fixture stdin failed"); };
        if (route === "account") observed.hookDidCreate?.();
        else queueMicrotask(() => observed.hookDidCreate?.());
        child.stdin.resume();
        return child;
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

const RANKED_CALLERS = ["MCP", "hook", "entry child", "process child"] as const;
const INELIGIBLE_POLICIES = [
  { name: "headless", policy: { allowExternalHooks: true, headless: true } },
  { name: "remote", policy: { allowExternalHooks: true,
    remoteControllerAuthority: { kind: "tailnet-controller" as const, actorId: "tailnet:fixture" as const } } },
  { name: "required isolation", policy: { allowExternalHooks: true } },
];

withSourceHostResources();

describe.runIf(process.platform === "win32")("ordinary Windows trace at b06e62407", () => {
  withSourceHostResources();

  beforeEach(() => {
    observed.events.length = 0;
    observed.next = 0;
    observed.fail = false;
    observed.childEntry = undefined;
    observed.holder = undefined;
    observed.account = false;
    observed.childRoute = undefined;
    observed.rankRoot = undefined;
    observed.positiveMxc = false;
    observed.mxcMcp = false;
    observed.accountWrapper = undefined;
    observed.supervisorMissing = false;
    observed.deferStart = false;
    observed.hookEnv = undefined;
    observed.hookFault = undefined;
    observed.hookDidCreate = undefined;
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

  it.each(RANKED_CALLERS.flatMap(caller => INELIGIBLE_POLICIES.flatMap(({ name, policy }) =>
    [false, true].map(missingSupervisor => ({ caller, name, policy, missingSupervisor })),
  )))("$caller ranked refusal with $name and missing supervisor=$missingSupervisor",
    async ({ caller, name, policy, missingSupervisor }) => {
      const root = mkdtempSync(join(tmpdir(), "ave-rank-"));
      const cwd = join(root, "project");
      const entryPath = join(cwd, "plugin.mjs");
      const data = join(root, "data");
      const label = "parity-ranked";
      const launch = nativePluginLaunch({ release: () => { observed.events.push("release launch plan"); } }, join(root, "staging"));
      const manifest = { id: label, name: label, version: "1.0.0", entry: "plugin.mjs", description: "Parity fixture",
        requires: { hostProtocol: "5" }, tools: [] };
      observed.rankRoot = root;
      observed.supervisorMissing = missingSupervisor;
      const tag = (message: string) => message.replaceAll(root, "<root>");
      const resources = getConfiguredHostResources();
      configureHostResources({ resourcePath: resources?.resourcePath ?? join(process.cwd(), "resources"), isPackaged: true });
      const unregister = registerMxcReleaseGateEvidence({
        ownProxySucceeded: true, otherListenerRefused: true, directEgressRefused: true,
        forgedLabelsAttributed: true, noWorkerPort: true, reparseSubstitutionRefused: true,
      });
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: true,
        srtWinReady: false, windowsBuild: null, mxc: { state: "available" } });
      let refusal: unknown;
      const registry = new ToolRegistry();
      const client = new McpClient({ id: label, transport: "stdio", command: process.execPath, cwd, args: ["parity-mcp"] },
        governanceWithPolicy(buildPolicy([stdioApproval(label, process.execPath)])), registry, unusedNetworkFetch);
      try {
        setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
        setWindowsSandboxSubstrate(substrate, mxcShellCapability());
        if (name === "required isolation") vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
        for (const path of [join(cwd, ".ave"), data, join(root, "storage"), launch.home, launch.temp]) mkdirSync(path, { recursive: true });
        await turnExtensionPolicyContext.run(policy, async () => {
          if (caller === "MCP") {
            await client.connect();
          } else if (caller === "hook") {
            const result = await runOneHookScript({
              id: label, hookType: "pre", command: [process.execPath, "parity-hook"], hookPath: process.execPath,
              configDir: cwd, source: "config",
              confinement: { kind: "bundled", pluginId: label, generationRoot: cwd, dataDir: cwd },
            }, payload, { cwd });
            const expected = new MxcWritableDenyAncestorError(join(cwd, ".ave", "commands"), cwd);
            expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining(expected.message) });
            refusal = { decision: result.decision, ...errorIdentity(expected), denied: tag(expected.denied), grant: tag(expected.grant) };
          } else {
            const factory = createOutOfProcessPluginFactory({
              manifest, childEntryPath: pluginChildEntryPath(),
              launch: caller === "entry child" ? { kind: "entry", entryPath } : { kind: "process" },
              prepareMxcChild: async () => {
                observed.events.push("prepare holder");
                return { ...launch, filesystemOwnership: { ...launch.filesystemOwnership,
                  writeRoots: [cwd, ...launch.filesystemOwnership.writeRoots] } };
              },
              registerSandboxEnvelope: () => ({ assertCurrent() {}, dispose() {}, quarantine() {}, terminating() {} }),
            });
            const instance = await factory({
              pluginId: label, pluginRoot: cwd, hostRoot: cwd, pluginDataDir: data, pluginSocketDir: join(data, "sockets"),
              userHome: root, aveHome: root, config: {}, hostApi: createNoopHostApiForTests(label, manifest, data),
            });
            await instance.stop?.();
          }
        });
      } catch (error) {
        refusal = error instanceof MxcWritableDenyAncestorError
          ? { ...errorIdentity(error), denied: tag(error.denied), grant: tag(error.grant) }
          : errorIdentity(error);
      } finally {
        await client.disconnect();
        vi.unstubAllEnvs();
        unregister();
        __resetActiveSandboxCapabilityForTest();
        __resetWindowsSandboxSubstrateForTest();
        configureHostResources(resources ?? { resourcePath: join(process.cwd(), "resources"), isPackaged: false });
        await cleanupTmpDir(root);
      }
      expect(refusal).toMatchObject({ code: caller === "process child" ? "process-entry-unconfined" : "writable-deny-ancestor" });
      expect({ refusal, creates: observed.next, events: observed.events, tools: registry.listAll().map(tool => tool.name) }).toMatchSnapshot();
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
    const root = scenario === "obstructed supervisor state" ? mkdtempSync(join(tmpdir(), "ave-parity-supervisor-")) : undefined;
    const state = root === undefined ? undefined : join(root, "supervisor-state");
    observed.holder = label => {
      observed.events.push(`prepare ${label}`);
      if (state === undefined) throw new MxcCapabilityUnavailableError("Native extension supervisor is unavailable");
      mxcSupervisorEnvironment({ SystemRoot: "C:\\Windows" }, state);
      throw new Error("Obstructed supervisor state unexpectedly initialized");
    };
    let failure: object | undefined;
    try {
      if (state !== undefined) writeFileSync(state, "fixture");
      await client.connect();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (state !== undefined) expect(error).toMatchObject({ constructor: Error, code: "EEXIST" });
      failure = { ...errorIdentity(error), message: state === undefined ? error.message : error.message.replace(state, "<state>") };
    } finally {
      await client.disconnect();
      if (root !== undefined) await cleanupTmpDir(root);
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

  it.each(["direct", "bundled", "MCP"] as const)("ordinary %s MXC holder verifies preparation, native admission and release", async caller => {
    const root = mkdtempSync(join(tmpdir(), "ave-parity-holder-"));
    const cwd = join(root, "project");
    const launch = nativePluginLaunch({}, join(root, "staging"));
    observed.rankRoot = root;
    observed.positiveMxc = true;
    observed.mxcMcp = caller === "MCP";
    const unregister = registerMxcReleaseGateEvidence({
      ownProxySucceeded: true, otherListenerRefused: true, directEgressRefused: true,
      forgedLabelsAttributed: true, noWorkerPort: true, reparseSubstitutionRefused: true,
    });
    const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: true,
      srtWinReady: false, windowsBuild: null, mxc: { state: "available" } });
    try {
      for (const path of [cwd, launch.home, launch.temp]) mkdirSync(path, { recursive: true });
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      const input = { cwd, command: fixtureExecutable(), args: ["fixture"], baseEnv: buildSafeChildEnv(), label: "parity holder",
        egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "parity" } } as const;
      if (caller === "MCP") {
        const registry = new ToolRegistry();
        const governance = governanceWithPolicy(buildPolicy([stdioApproval("parity", input.command)]));
        const client = new McpClient({ id: "parity", transport: "stdio", command: input.command, cwd, sandboxRoot: cwd, args: ["parity-mcp"] },
          governance, registry, unusedNetworkFetch);
        try {
          await client.connect();
          observed.events.push(`published ${registry.listAll().map(tool => tool.name).join(",")}`);
        } finally {
          await client.disconnect(true);
        }
        expect({ tools: registry.listAll().map(tool => tool.name), events: observed.events }).toMatchSnapshot();
        return;
      }
      const { spawnMxcBundledHolder } = await vi.importActual<typeof import("../../sandbox/wrap-bundled-command.js")>("../../sandbox/wrap-bundled-command.js");
      const holder = caller === "bundled"
        ? await spawnMxcBundledHolder({ ...input, holderEnv: {}, allowRead: [], allowWrite: [cwd], ownedReadRoots: [],
          assertStillValid: () => { observed.events.push("check caller"); } })
        : await spawnMxcConfinedChild({
          ...launch, ...input, holder: {},
          allowWrite: [...launch.filesystemOwnership.writeRoots, cwd],
          filesystemOwnership: { ...launch.filesystemOwnership, writeRoots: [...launch.filesystemOwnership.writeRoots, cwd] },
          assertRequest: () => { observed.events.push("admit request"); },
        });
      await holder.release();
      expect({ confinement: holder.confinement, events: observed.events }).toMatchSnapshot();
    } finally {
      unregister();
      __resetActiveSandboxCapabilityForTest();
      __resetWindowsSandboxSubstrateForTest();
      await cleanupTmpDir(root);
    }
  });

  it("ordinary account holder grants access, starts the wrapper and sends the relay request", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-parity-account-holder-"));
    observed.account = true;
    const child = Object.assign(new EventEmitter(), { pid: 31001, exitCode: null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    const serving = acceptHostOverLoopback({ announce: line => child.stdout.write(line), acceptTimeoutMs: 2_000, handshakeTimeoutMs: 2_000 });
    void serving.catch(() => undefined);
    observed.accountWrapper = () => { observed.events.push("create account wrapper"); return child; };
    try {
      const { spawnWindowsBundledProcess } = await vi.importActual<typeof import("../../sandbox/wrap-bundled-command.js")>("../../sandbox/wrap-bundled-command.js");
      const holder = await spawnWindowsBundledProcess({
        label: "parity account", command: process.execPath, args: ["fixture"], cwd: root, baseEnv: buildSafeChildEnv(),
        allowRead: [], allowWrite: [root], egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "parity" },
        assertStillValid() { observed.events.push("check caller"); },
      });
      const socket = await serving;
      try {
        holder.stdin.end("fixture input");
        const chunks: Buffer[] = [];
        for await (const chunk of socket) chunks.push(chunk as Buffer);
        const received = Buffer.concat(chunks).toString();
        const end = received.indexOf("\n");
        const request = JSON.parse(received.slice(0, end)) as { command: string; args: string[]; cwd: string };
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
        holder.releaseHold();
        await vi.waitFor(() => expect(observed.events).toContain("release account grant"));
        expect({ command: request.command === process.execPath, args: request.args, cwd: request.cwd === root,
          input: received.slice(end + 1), events: observed.events }).toMatchSnapshot();
      } finally {
        socket.destroy();
      }
    } finally {
      child.stdout.destroy();
      child.stdin.destroy();
      child.stderr.destroy();
      await cleanupTmpDir(root);
    }
  });

  it.each([false, true])("ordinary account relay handles its announcement with refusal=%s", async refuse => {
    const announcement = new PassThrough();
    const failure = deferred<string>();
    const { stdin, stdout } = relayStdioOverLoopback({
      stdout: announcement, exited: new Promise(() => {}), timeoutMs: 2_000,
      request: { command: "fixture-target", args: ["argument"], env: { FIXTURE: "value" } },
      onFailure: error => failure.resolve(error.message),
    });
    stdout.resume();
    try {
      if (refuse) {
        const drained = new Promise<void>(resolve => stdout.once("end", resolve));
        announcement.write("unexpected output before announce\n");
        stdin.end("fixture input");
        await drained;
        expect({ failure: await failure.promise, outputEnded: stdout.readableEnded }).toMatchSnapshot();
        return;
      }
      const accepted = await acceptHostOverLoopback({
        announce: line => { announcement.write(line); }, acceptTimeoutMs: 2_000, handshakeTimeoutMs: 2_000,
      });
      try {
        stdin.end("fixture input");
        const chunks: Buffer[] = [];
        for await (const chunk of accepted) chunks.push(chunk as Buffer);
        expect(Buffer.concat(chunks).toString()).toMatchSnapshot();
      } finally {
        accepted.destroy();
      }
    } finally {
      announcement.destroy();
      stdin.destroy();
      stdout.destroy();
    }
  });

  it.each([false, true])("ordinary holder lifetime runs cleanup once with failure=%s", async fail => {
    const cleanup = vi.fn(async () => {
      if (fail) throw new MxcProcessCleanupError("Cleanup was unverified");
    });
    const lifetime = registerMxcHolderLifetime("parity holder", cleanup);
    const first = lifetime.release();
    const second = lifetime.release();
    const outcome = await first.then(() => "released", errorIdentity);
    expect({ outcome, calls: cleanup.mock.calls.length, joined: first === second }).toMatchSnapshot();
  });

  it.each(["architecture", "runtime"] as const)("ordinary MXC supervisor rejects unsupported %s", async kind => {
    const target = kind === "architecture" ? process : process.versions;
    const key = kind === "architecture" ? "arch" : "node";
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (!descriptor) throw new Error(`Missing ${key} descriptor`);
    Object.defineProperty(target, key, { ...descriptor, value: kind === "architecture" ? "ia32" : "0.0.0" });
    try {
      const failure = await bootstrapMxcSupervisor("").then(() => undefined, errorIdentity);
      expect(failure).toBeDefined();
      expect(failure).toMatchSnapshot();
    } finally {
      Object.defineProperty(target, key, descriptor);
    }
  });

  it.each(["fresh", "existing", "file", "file ancestor", "invalid Windows directory"] as const)(
    "ordinary MXC supervisor state preparation: %s",
    async scenario => {
      const root = mkdtempSync(join(tmpdir(), "ave-parity-supervisor-"));
      const parent = join(root, "parent");
      const state = join(parent, "supervisor-state");
      const base = { SystemRoot: scenario === "invalid Windows directory" ? "Windows" : "C:\\Windows",
        PATH: "C:\\Tools", LOCALAPPDATA: root, NODE_OPTIONS: "--trace-warnings" };
      try {
        if (scenario === "existing") mkdirSync(state, { recursive: true });
        if (scenario === "file") {
          mkdirSync(parent);
          writeFileSync(state, "fixture");
        }
        if (scenario === "file ancestor") writeFileSync(parent, "fixture");
        let environment: Record<string, string> | undefined;
        let error: ReturnType<typeof errorIdentity> | undefined;
        try {
          environment = mxcSupervisorEnvironment(base, state);
          if (environment.LOCALAPPDATA === state) environment.LOCALAPPDATA = "<state>";
        } catch (cause) {
          error = errorIdentity(cause);
        }
        expect({ environment, error, stateExists: existsSync(state) }).toMatchSnapshot();
      } finally {
        await cleanupTmpDir(root);
      }
    },
  );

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
      diagnosticSubject: "mcp.json#fixture",
      localExecution: {
        sourceId: "parity-local", receiptScope: { child: "fixture", physicalPath: root },
        signal: new AbortController().signal, launchReason: "reload", source: "linked", scope: "profile",
        refreshPolicy: async () => {}, isCurrent: () => true, assertStart: () => {},
        assertReconnect: () => {}, componentDir: () => root,
        componentLaunchEvidence: () => ({ generation: owner.generationId, commandDefinition: process.execPath,
          packageHash: "d".repeat(64), assertPackageCurrent: () => {} }),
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

  it.each(["bundled-stdio-replacement", "bundled-stdio-start-failure", "bundled-stdio-account"])("%s", async scenario => {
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
      observed.account = scenario === "bundled-stdio-account";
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

  it.each(["legacy", "account", "mxc"] as const)("bundled plugin command hook with %s", async route => {
    const root = mkdtempSync(join(tmpdir(), "ave-parity-hook-"));
    observed.account = route === "account";
    if (route === "mxc") observed.holder = label => {
      const child = makeFixtureTarget("mxc", "parity-hook");
      const completion = new Promise(resolve => child.once("close", exitCode => resolve({ exitCode, timedOut: false })));
      return {
        confinement: "windows-mxc", process: { ...child, completion },
        release: async () => { observed.events.push(`release ${label}`); child.kill(); },
      };
    };
    const hook: RunnableHook = {
      id: "plugin-command-hook", hookType: "pre", command: [process.execPath, "parity-hook"],
      configDir: root, hookPath: process.execPath, source: "config",
      env: { PARITY_HOOK_ENV: "configured", PLUGIN_ROOT: "configured-root", PLUGIN_DATA: "configured-data" },
      ...(route === "legacy" ? {} : { confinement: { kind: "bundled", pluginId: "parity", generationRoot: root, dataDir: root } }),
      pluginOwner: { pluginId: "parity", pluginVersion: "1", activationId: "first", generationId: "generation",
        localId: "pre", fingerprint: "fixture" },
    };
    try {
      const { decision, reason } = await runOneHookScript(hook, payload, { cwd: root });
      const environment = Object.fromEntries(["PARITY_HOOK_ENV", "PLUGIN_ROOT", "PLUGIN_DATA"].map(key =>
        [key, observed.hookEnv?.[key]?.replaceAll(root, "<root>")]));
      expect({ decision, reason, creates: observed.next, events: observed.events, environment }).toMatchSnapshot();
    } finally {
      await cleanupTmpDir(root);
    }
  });

  it.each([
    { route: "account", fault: "cancel" }, { route: "account", fault: "invalidate" },
    { route: "legacy", fault: "cancel" }, { route: "legacy", fault: "timeout" }, { route: "legacy", fault: "stdin" },
  ] as const)("ordinary $route hook handles $fault after creation", async ({ route, fault }) => {
    const root = mkdtempSync(join(tmpdir(), "ave-parity-hook-failure-"));
    const abort = new AbortController();
    let valid = true;
    observed.account = route === "account";
    observed.hookFault = fault;
    observed.hookDidCreate = () => {
      if (fault === "cancel") abort.abort();
      if (fault === "invalidate") valid = false;
    };
    const hook: RunnableHook = {
      id: "plugin-command-hook", hookType: "pre", command: [process.execPath, "parity-hook"],
      configDir: root, hookPath: process.execPath, source: "config", timeoutMs: 25, validateTrust: () => valid,
      ...(route === "account" ? { confinement: { kind: "bundled", pluginId: "parity", generationRoot: root, dataDir: root } } : {}),
      pluginOwner: { pluginId: "parity", pluginVersion: "1", activationId: "first", generationId: "generation", localId: "pre", fingerprint: "fixture" },
    };
    try {
      const { decision, reason } = await runOneHookScript(hook, payload, { cwd: root, abortSignal: abort.signal });
      expect(decision).toBe("deny");
      expect(observed.next).toBe(1);
      expect({ decision, reason, events: observed.events }).toMatchSnapshot();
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

  it("ordinary user account hook handles shell policy change after creation", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-parity-hook-policy-"));
    const { substrate } = planWindowsSandbox({
      shellRequested: true, workerRequested: true, srtWinReady: true, windowsBuild: null, mxc: { state: "available" },
    });
    observed.account = true;
    observed.hookFault = "invalidate";
    observed.hookDidCreate = () => __resetWindowsSandboxSubstrateForTest();
    try {
      setShellSandboxRequestedAtBoot(true);
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      const plan = getHostShellExecutionPlan();
      const script = join(root, "check.ps1");
      const { decision, reason } = await runOneHookScript({
        id: "user-shell-policy-parity", hookType: "pre", command: ["powershell.exe", "-File", script],
        configDir: root, hookPath: script, source: "config",
      }, payload, { cwd: root, authorizeCommand: async () => ({ decision: "allow", reason: "fixture", plan }) });
      expect(decision).toBe("deny");
      expect(observed.next).toBe(1);
      expect({ decision, reason, events: observed.events }).toMatchSnapshot();
    } finally {
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      await cleanupTmpDir(root);
    }
  });

  it.each(["entry", "entry with account", "entry with holder", "process", "process with account", "process with holder"] as const)(
    "plugin-child %s", async kind => {
    const root = mkdtempSync(join(tmpdir(), "ave-ordinary-parity-"));
    const pluginId = "parity-child";
    const entryPath = join(root, "plugin.mjs");
    const data = join(root, "data");
    const manifest = {
      id: pluginId, name: pluginId, version: "1.0.0", entry: "plugin.mjs", description: "Parity fixture",
      requires: { hostProtocol: "5" }, tools: [],
    };
    const runtimeEntry = pluginChildEntryPath();
    const entry = kind.startsWith("entry");
    observed.childRoute = kind.endsWith("account") ? "account" : kind === "entry with holder" ? "mxc" : undefined;
    observed.account = observed.childRoute === "account";
    const factory = createOutOfProcessPluginFactory({
      manifest, childEntryPath: runtimeEntry,
      launch: entry ? { kind: "entry", entryPath } : { kind: "process" },
      ...(kind.endsWith("holder") ? {
        prepareMxcChild: async () => {
          observed.events.push("prepare holder");
          if (entry) return nativePluginLaunch({ release: () => { observed.events.push("release launch plan"); } });
          throw new Error("Unexpected holder preparation");
        },
        registerSandboxEnvelope: () => ({ assertCurrent() {}, dispose() {}, quarantine() {}, terminating() {} }),
      } : {}),
    });
    observed.childEntry = observed.childRoute === undefined ? runtimeEntry : undefined;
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
