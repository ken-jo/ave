import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import * as permissionLog from "../../lib/permission-log.js";
import { readAveHomeTreeDigestSync } from "../../shared/ave-home-trust.js";
import { PluginHookTrustStore } from "../../hooks/plugin-hook-projection.js";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { admittedMxcChild, nativePluginLaunch } from "../../__tests__/support/mxc-plugin-launch.js";
import { consumePluginChildInput } from "../../__tests__/support/plugin-child-input.js";
import { servePluginChild } from "../../plugins/isolation/plugin-child-main.js";
import { SYNTHETIC_MXC_STAGING_PARENT } from "../../__tests__/support/mxc-staging-parent.js";
import { createOutOfProcessPluginFactory } from "../../plugins/isolation/out-of-process-plugin.js";
import { PluginChildTerminationUnverifiedError } from "../../plugins/isolation/plugin-child-transport.js";
import { createNoopHostApiForTests } from "../../plugins/runtime.js";
import type { ConfinedChildSpec, MxcConfinedChildSpec } from "../confined-child.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "../../mcp/__tests__/test-helpers.js";
import { McpClient } from "../../mcp/mcp-client.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { PluginMcpTrustStore, prepareBundledMcpProjection } from "../../mcp/plugin-mcp-projection.js";
import { userServerFingerprint } from "../../mcp/user-server-trust.js";
import { ToolRegistry } from "../../tools/registry.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { turnExtensionPolicyContext, type TurnExtensionPolicy } from "../../shared/turn-extension-policy.js";
import { resolveHostProgram } from "../../shared/host-program-path.js";
import type { ApprovalRequestInput } from "../approval-gate.js";
import { createExtensionStartAsker } from "../extension-start-asker.js";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { __resetExtensionStartsForTest, listPendingExtensionStarts, mcpStdioStartKey, setExtensionStartAsker, settlePendingExtensionStarts } from "../extension-start-consent.js";
import { MxcExternalImageLimitationError, MxcImagePathUnverifiedError, MxcProcessCleanupError, MxcProtectedNameLimitationError, MxcWritableDenyAncestorError, type MxcProtectedNameProof } from "../mxc-extension-errors.js";
import { isMcpServerWrapped } from "../sandbox-capability.js";
import { assertMxcSupervisorPayloadStatic } from "../mxc-extension-process.js";
import { planWindowsExtensionHolder } from "../mxc-extension-readiness.js";
import { getWindowsContainerBackendLossEpoch, observeWindowsBackend, reportWindowsBackendLoss, type WindowsBackendEvidence } from "../windows-confinement-evidence.js";
import { configureWindowsNoRecordPolicy, registerMxcReleaseGateRefusal } from "../windows-extension-release-gate.js";
import { openWindowsExtensionAttempt, windowsExtensionKey } from "../windows-extension-lifecycle.js";
import { captureWindowsLaunchFile, captureWindowsLaunchPath } from "../windows-launch-identity.js";
import { admitWindowsExtensionStart, configureWindowsExtensionDesktop, runWithWindowsExtensionDesktopOwner, startTrustedWindowsExtension, windowsExtensionPlatformCandidate, type WindowsExtensionAdmissionInput } from "../windows-extension-launch.js";

const definition = Object.freeze({ componentId: "fixture" });
const platformCause = { kind: "unsupported-isolation-backend", code: "mxc-base-container-unavailable" } as const;
const optionalLocalStart = {
  definition,
  ownerPresent: true,
  origin: "local-desktop",
  isolation: "optional",
  component: "mcp-stdio",
  confinedAncestor: false,
  liveDeny: false,
  backend: { kind: "unsupported", cause: platformCause, current: true, helperHealthy: true },
} satisfies WindowsExtensionAdmissionInput<typeof definition>;

describe("Windows extension start admission", () => {
  it("admits exact host approval for a completed supported incompatibility code", () => {
    expect(admitWindowsExtensionStart(optionalLocalStart)).toEqual({ route: "ordinary-windows", cause: platformCause, definition });
  });

  it.each([
    { isolation: "required" }, { confinedAncestor: true }, { component: "process-kind" }, { component: "worker" },
    { origin: "remote" }, { origin: "headless" }, { origin: "scheduled" }, { origin: "unattended" },
    { ownerPresent: false }, { liveDeny: true },
    { backend: { ...optionalLocalStart.backend, current: false } },
    { backend: { ...optionalLocalStart.backend, helperHealthy: false } },
  ] as const)("refuses ordinary launch with %j", override => {
    expect(admitWindowsExtensionStart({ ...optionalLocalStart, ...override }).route).toBe("deny");
  });

  it("accepts only typed host admission candidates", () => {
    expectTypeOf<Parameters<typeof admitWindowsExtensionStart>[0]["backend"]["kind"]>()
      .toEqualTypeOf<"unsupported" | "mxc-limitation">();
  });
});


const runtime = vi.hoisted(() => {
  const account = { isCurrent: () => true, refresh: vi.fn<() => Promise<WindowsBackendEvidence>>() };
  const container = { isCurrent: () => true, refresh: async (): Promise<WindowsBackendEvidence> => ({
    epoch: 1, state: "absent", platformIncompatibility: "mxc-base-container-unavailable",
  }) };
  return {
    account, container, realEvidence: false, helperIdentity: "fixture helper",
    unavailablePlan: { selectedBackend: "none", readiness: "unavailable" },
    offPlan: { selectedBackend: "none", readiness: "off" },
    checkingPlan: { selectedBackend: "none", readiness: "checking" },
    rejectedPlan: { selectedBackend: "none", readiness: "rejected" },
    unavailableMxc: { mxc: { state: "unavailable", reason: "container-unavailable", containerBackendAbsent: true },
      accountBackendAbsent: true },
    ready: false, spawn: vi.fn(), spawnHolder: vi.fn(), spawnPluginChild: vi.fn(),
    mxcPlan: { selectedBackend: "mxc", readiness: "ready" },
    extensionPlan: undefined as ReturnType<typeof planWindowsExtensionHolder> | undefined,
    readiness: "unavailable" as "unavailable" | "off" | "checking" | "rejected",
    releaseRefused: false, releaseRegistered: true, typedPlatformAbsence: true,
    legacyTarget: undefined as string | undefined, legacySpawn: vi.fn(),
    bootstrap: undefined as { path: string; contents: string } | undefined,
    projectIdentity: undefined as { root: string; fileId: string } | undefined,
    imageAlias: undefined as { path: string; target: string } | undefined,
    resourcePath: undefined as string | undefined,
    revisions: new Map<string, string>(), deniedPaths: [] as string[], deniedWritePaths: [] as string[],
    verifySdk: vi.fn<(nodeModules: string) => void>(), verifySupervisor: vi.fn(),
    accountSelected: false, accountSpawn: vi.fn(), accountGrant: vi.fn(),
  };
});
vi.mock("../../../scripts/lib/mxc-sdk-integrity.mjs", async original => ({
  ...await original<typeof import("../../../scripts/lib/mxc-sdk-integrity.mjs")>(),
  verifyMxcSdk: runtime.verifySdk,
  verifyMxcSupervisorRuntime: runtime.verifySupervisor,
}));
vi.mock("../mxc-supervisor-transport.js", async original => ({
  ...await original<typeof import("../mxc-supervisor-transport.js")>(),
  assertMxcSupervisorRuntimeSupported: () => {},
}));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      if (args[0] === runtime.legacyTarget) runtime.legacySpawn();
      return actual.spawn(...args);
    },
  };
});
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => runtime.bootstrap?.path === args[0]
      ? Buffer.from(runtime.bootstrap.contents) : fs.readFileSync(...args),
  };
});

vi.mock("../../shared/windows-path-facts.js", async (original) => ({
  ...await original<typeof import("../../shared/windows-path-facts.js")>(),
  readWindowsDacls: () => [{ exists: true, currentUserSid: "S-1-5-21-1000", elevated: false }],
}));
vi.mock("../../main/windows-job-launcher.js", () => ({ resolveWindowsJobLauncher: () => process.execPath }));
vi.mock("../../main/host-resources.js", async original => {
  const actual = await original<typeof import("../../main/host-resources.js")>();
  return { ...actual, getHostResources: () => runtime.resourcePath === undefined ? actual.getHostResources()
    : { resourcePath: runtime.resourcePath, isPackaged: true } };
});
vi.mock("../sandbox-capability.js", async (original) => ({
  ...await original<typeof import("../sandbox-capability.js")>(),
  getExtensionBackendPlan: () => runtime.ready ? runtime.mxcPlan
    : runtime.extensionPlan ?? (runtime.realEvidence ? runtime.unavailablePlan : {
      unavailable: runtime.unavailablePlan, off: runtime.offPlan, checking: runtime.checkingPlan, rejected: runtime.rejectedPlan,
    }[runtime.readiness]),
  getWindowsSandboxSubstrate: () => runtime.realEvidence ? runtime.unavailableMxc : ({ mxc: {
    state: "unavailable", reason: "container-unavailable",
    ...(runtime.typedPlatformAbsence ? { containerBackendAbsent: true } : {}),
  } }),
}));
vi.mock("../asrt-sandbox.js", async (original) => ({
  ...await original<typeof import("../asrt-sandbox.js")>(),
  isPluginWorkerConfinementActive: () => runtime.accountSelected,
  checkAsrtDependencies: async () => ({ accountBackendAbsent: true, errors: [], warnings: [] }),
  getUserReadDenies: () => runtime.deniedPaths,
  getUserWriteDenies: () => runtime.deniedWritePaths,
}));
vi.mock("../windows-extension-release-gate.js", async (original) => ({
  ...await original<typeof import("../windows-extension-release-gate.js")>(),
  getMxcExtensionReleaseGateState: () => runtime.releaseRefused ? { state: "unavailable", reason: "request-rejected" }
    : runtime.releaseRegistered ? { state: "available" } : undefined,
}));
vi.mock("../mxc-windows.js", async original => ({
  ...await original<typeof import("../mxc-windows.js")>(),
  detectHostMxcPrerequisites: async () => ({ ...runtime.unavailableMxc.mxc, baseContainerApiPresent: false,
    platformIncompatibility: "mxc-base-container-unavailable" }),
  getHostWxcExecIdentity: () => runtime.helperIdentity,
}));
vi.mock("../windows-confinement-evidence.js", async original => {
  const actual = await original<typeof import("../windows-confinement-evidence.js")>();
  return { ...actual, get WINDOWS_BACKEND_EVIDENCE() {
    return runtime.realEvidence ? actual.WINDOWS_BACKEND_EVIDENCE : { account: runtime.account, container: runtime.container };
  } };
});
vi.mock("../admitted-obligation.js", async original => ({
  ...await original<typeof import("../admitted-obligation.js")>(),
  admitWindowsLookupPaths: (paths: string[]) => new Map(paths.filter(path => path !== runtime.bootstrap?.path).map(path => [
    path, { target: runtime.imageAlias?.path === path ? runtime.imageAlias.target : path,
      kind: /\.[jt]s$/iu.test(path) && !existsSync(path) ? "missing" : /\.(exe|asar|[jt]s)$/iu.test(path) ? "file" : "dir", identity: {
      volumeSerial: "fixture", fileId: runtime.projectIdentity?.root === path ? runtime.projectIdentity.fileId : path,
    } },
  ])),
}));
vi.mock("../../sandbox/wrap-bundled-command.js", async original => ({
  ...await original<typeof import("../../sandbox/wrap-bundled-command.js")>(),
  isMxcExtensionBackendSelected: () => runtime.ready,
  spawnMxcBundledHolder: (...args: unknown[]) => runtime.spawnHolder(...args),
}));
vi.mock("../confined-child.js", async original => ({
  ...await original<typeof import("../confined-child.js")>(),
  spawnConfinedChild: (spec: ConfinedChildSpec) => runtime.accountSpawn(spec),
  spawnMxcConfinedChild: (spec: MxcConfinedChildSpec) => runtime.spawnPluginChild(spec),
}));
vi.mock("../windows-acl-grant-holder.js", async original => ({
  ...await original<typeof import("../windows-acl-grant-holder.js")>(),
  holdWindowsFilesystemGrant: () => runtime.accountGrant(),
}));
vi.mock("../mxc-runtime-root.js", async original => ({
  ...await original<typeof import("../mxc-runtime-root.js")>(),
  mxcStagingParent: () => SYNTHETIC_MXC_STAGING_PARENT,
}));
vi.mock("../../plugins/isolation/mxc-plugin-child-launch.js", async original => ({
  ...await original<typeof import("../../plugins/isolation/mxc-plugin-child-launch.js")>(),
  prepareMxcPluginChildLaunch: async () => nativePluginLaunch(),
}));
vi.mock("../windows-extension-job.js", async original => ({
  ...await original<typeof import("../windows-extension-job.js")>(),
  startWindowsExtensionJob: (...args: unknown[]) => runtime.spawn(...args),
}));
vi.mock("../windows-extension-trust.js", async (original) => ({
  ...await original<typeof import("../windows-extension-trust.js")>(),
  WindowsExtensionTrust: class {
    epoch = 0;
    revision(id: string) { return runtime.revisions.get(id); }
    remember(id: string, isCurrent: () => boolean) {
      if (!isCurrent()) throw new Error("Fixture trust became stale");
      runtime.revisions.set(id, id);
      return id;
    }
  },
  windowsExtensionFingerprintKey: () => Buffer.alloc(32, 7),
  prepareWindowsExtensionTrustStorage: async () => {},
}));

describe.runIf(process.platform === "win32")("ordinary Windows target admission", () => {
  let cwd: string;
  let command: string;
  let signal: AbortController;
  let policyEpoch: string;
  const owner = {};
  const startMxc = vi.fn(async (_retain?: (proof: MxcProtectedNameProof) => void) => "confined");
  const input = () => ({
    kind: "mcp-stdio" as const, componentId: cwd, source: "fixture", generation: "fixture",
    command, args: [], cwd, environment: {}, isolation: "optional" as const,
    assertCurrent: () => {}, signal: signal.signal,
  });
  const begin = async (start: Omit<Parameters<typeof startTrustedWindowsExtension>[0], "attempt"> = input(), retire?: () => Promise<void>) => {
    const key = windowsExtensionKey(start.kind, null, start.componentId);
    if (retire) {
      const incumbent = openWindowsExtensionAttempt(key);
      incumbent.assertCreate("mxc");
      incumbent.live(async () => { await retire(); incumbent.settle("verified"); });
    }
    const attempt = openWindowsExtensionAttempt(key);
    return runWithWindowsExtensionDesktopOwner("local", signal.signal, async () => {
      try {
        const launched = await startTrustedWindowsExtension({ ...start, attempt }, startMxc);
        if (launched.route === "ordinary-windows") {
          attempt.live();
          void launched.process.exit?.then(outcome => attempt.settle(outcome.kind === "verified" ? "verified" : "unconfirmed"));
        }
        return launched;
      } finally {
        attempt.abandon();
      }
    });
  };
  beforeEach(() => {
    runtime.deniedPaths = [];
    runtime.deniedWritePaths = [];
    cwd = mkdtempSync(join(tmpdir(), "ordinary-windows-start-"));
    command = join(cwd, "target.exe");
    writeFileSync(command, "first image");
    policyEpoch = "first policy";
    configureWindowsExtensionDesktop({ secrets: async () => ({ read: () => null, write: () => {} }),
      surface: () => owner, policyEpoch: () => policyEpoch });
    signal = new AbortController();
    runtime.ready = false;
    runtime.accountSelected = false;
    runtime.accountSpawn.mockReset();
    runtime.accountGrant.mockReset();
    runtime.realEvidence = false;
    runtime.helperIdentity = "fixture helper";
    runtime.extensionPlan = undefined;
    runtime.account.refresh.mockReset().mockResolvedValue({ epoch: 1, state: "absent" });
    runtime.readiness = "unavailable";
    runtime.releaseRefused = false;
    runtime.releaseRegistered = true;
    runtime.bootstrap = undefined;
    runtime.projectIdentity = undefined;
    runtime.imageAlias = undefined;
    runtime.resourcePath = undefined;
    runtime.revisions.clear();
    runtime.spawn.mockReset();
    runtime.spawnHolder.mockReset();
    runtime.spawnPluginChild.mockReset();
    startMxc.mockReset();
    runtime.verifySdk.mockReset();
    runtime.verifySupervisor.mockReset();
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "");
  });
  afterEach(() => {
    setExtensionStartAsker(undefined);
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });
  const answer = (response: "yes" | "no", beforeAnswer = () => {}) => {
    setExtensionStartAsker({ ask: async (starts) => {
      beforeAnswer();
      return new Map(starts.map(start => [start.key, response]));
    }, notify: () => {} });
  };

  it.each(["deny", "changed image", "cancelled", "required isolation"] as const)("creates no target for %s", async reason => {
    answer(reason === "deny" ? "no" : "yes", () => {
      if (reason === "changed image") writeFileSync(command, "replacement image");
      if (reason === "cancelled") signal.abort();
    });
    if (reason === "required isolation") vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
    await expect(begin()).rejects.toThrow();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(startMxc).not.toHaveBeenCalled();
  });

  it("creates no target when the installed MCP package changes while the card is open", async () => {
    const tree = join(cwd, "server");
    mkdirSync(tree);
    const coveredFile = join(tree, "support.js");
    writeFileSync(coveredFile, "original package support");
    const digest = readAveHomeTreeDigestSync(tree);
    const start = { ...input(), assertPackageCurrent: () => {
      if (readAveHomeTreeDigestSync(tree) !== digest) throw new Error("Package files changed");
    } };
    answer("yes", () => writeFileSync(coveredFile, "changed package support"));
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });
    await expect(begin(start)).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a changed installed MCP package at recovered MXC creation", async () => {
    const tree = join(cwd, "server");
    mkdirSync(tree);
    const support = join(tree, "support.js");
    writeFileSync(support, "original package support");
    const digest = readAveHomeTreeDigestSync(tree);
    const id = "installed-mcp-fallback";
    const config = { id, transport: "stdio" as const, command, cwd, marketplacePayloadRoot: tree };
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(id, command)]));
    const client = new McpClient(config, governance, new ToolRegistry(), unusedNetworkFetch,
      undefined, undefined, undefined, undefined, { id: cwd, root: cwd }, {
        root: tree, digest,
        assertCurrent: () => {
          if (readAveHomeTreeDigestSync(tree) !== digest) throw new Error("Package files changed");
        },
      });
    const preparing = deferred<void>();
    const resume = deferred<void>();
    const create = vi.fn();
    answer("yes", () => { runtime.ready = true; });
    runtime.spawnHolder.mockImplementation(async ({ assertStillValid }: {
      assertStillValid(phase?: "create"): void;
    }) => {
      assertStillValid();
      preparing.resolve();
      await resume.promise;
      assertStillValid("create");
      create();
      throw new Error("Fixture reached MXC create");
    });

    const connection = runWithWindowsExtensionDesktopOwner("local", signal.signal, () => client.connect());
    const earlySettlement = () => { throw new Error("MCP connection settled before MXC preparation"); };
    try {
      await Promise.race([preparing.promise, connection.then(earlySettlement, earlySettlement)]);
      writeFileSync(support, "changed package support");
    } finally {
      resume.resolve();
    }
    const failure = await connection.catch((error: unknown) => error);
    expect(create).not.toHaveBeenCalled();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(failure).toMatchObject({ message: "Package files changed" });
  });

  it.each(["failed preflight", "denied"] as const)(
    "does not retire the incumbent after %s",
    async outcome => {
      const calls: string[] = [];
      const retireIncumbent = vi.fn(async () => { calls.push("stop"); });
      answer(outcome === "denied" ? "no" : "yes", () => calls.push("decision"));
      runtime.spawn.mockImplementation(async (admission: { beforeCreate?: () => Promise<void>; assertCreate(): void }) => {
        if (outcome === "failed preflight") throw new Error("Helper preflight failed");
        await admission.beforeCreate?.();
        admission.assertCreate();
        calls.push("create");
        throw new Error("Fixture reached create");
      });
      await expect(begin(input(), retireIncumbent)).rejects.toThrow();
      expect(calls).toEqual(["decision"]);
    },
  );

  it("retires ordinary authority when MXC becomes ready during approval", async () => {
    answer("yes", () => { runtime.ready = true; });
    await expect(begin()).resolves.toEqual({ route: "mxc", process: "confined" });
    expect(startMxc).toHaveBeenCalledOnce();
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("asks again when only the physical project identity changes", async () => {
    const root = join(cwd, "project");
    mkdirSync(root);
    runtime.projectIdentity = { root, fileId: "first-project" };
    const start = { ...input(), project: { id: "project", root } };
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementationOnce(async ([request]) => new Map([[request!.key, "trust-definition"]]))
      .mockImplementationOnce(async ([request]) => new Map([[request!.key, "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      throw new Error("Fixture completed authorization");
    });

    await expect(begin(start)).rejects.toThrow("Fixture completed authorization");
    await expect(begin(start)).rejects.toThrow("Fixture completed authorization");
    expect(ask).toHaveBeenCalledOnce();
    runtime.projectIdentity.fileId = "replacement-project";
    await expect(begin(start)).rejects.toThrow();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(runtime.spawn).toHaveBeenCalledTimes(2);
  });

  it.each(["node.exe", "node22.exe"])("asks again when the script behind an aliased %s changes", async name => {
    const target = join(cwd, name);
    const script = join(cwd, "server.js");
    writeFileSync(target, "interpreter image");
    writeFileSync(script, "first script");
    runtime.imageAlias = { path: command, target };
    const start = { ...input(), args: ["--no-warnings", "--", "server.js"] };
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementationOnce(async ([request]) => new Map([[request!.key, "trust-definition"]]))
      .mockImplementationOnce(async ([request]) => new Map([[request!.key, "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      throw new Error("Fixture completed authorization");
    });

    await expect(begin(start)).rejects.toThrow("Fixture completed authorization");
    expect(runtime.spawn).toHaveBeenCalledWith(expect.objectContaining({ image: target }));
    await expect(begin(start)).rejects.toThrow("Fixture completed authorization");
    expect(ask).toHaveBeenCalledOnce();
    writeFileSync(script, "replacement script");
    await expect(begin(start)).rejects.toThrow();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(runtime.spawn).toHaveBeenCalledTimes(2);
  });

  it.each(["relative", "resolved"])("binds Windows MCP trust to the %s direct script", async form => {
    const image = join(cwd, "bun.exe");
    const script = join(cwd, "server.ts");
    writeFileSync(image, "interpreter image");
    writeFileSync(script, "first script");
    const config = { id: "direct-script", transport: "stdio" as const, command: image, cwd,
      args: [form === "relative" ? "./server.ts" : script] };
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(config.id, image)]));
    const connect = () => runWithWindowsExtensionDesktopOwner("local", signal.signal,
      () => new McpClient(config, governance, new ToolRegistry(), unusedNetworkFetch).connect());
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementationOnce(async ([request]) => new Map([[request!.key, "trust-definition"]]))
      .mockImplementationOnce(async ([request]) => new Map([[request!.key, "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      throw new Error("Fixture completed authorization");
    });

    await expect(connect()).rejects.toThrow("Fixture completed authorization");
    expect(ask.mock.calls[0]?.[0][0]?.trustedWindows).toMatchObject({ command: image, argv: config.args });
    expect(runtime.revisions.size).toBe(1);
    await expect(connect()).rejects.toThrow("Fixture completed authorization");
    expect(ask).toHaveBeenCalledOnce();

    writeFileSync(script, "replacement script");
    await expect(connect()).rejects.toThrow("Trusted Windows extension start was refused");
    expect(ask).toHaveBeenCalledTimes(2);

    unlinkSync(script);
    await expect(connect()).rejects.toMatchObject({ code: "mcp-entry-script-unidentified" });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(runtime.spawn).toHaveBeenCalledTimes(2);
  });

  function pluginChildFixture(pluginId: string) {
    const bootstrap = join(cwd, "child.js");
    writeFileSync(bootstrap, "fixture bootstrap");
    mkdirSync(join(cwd, "storage"));
    const registration = { assertCurrent: vi.fn(), dispose: vi.fn(), quarantine: vi.fn(), terminating: vi.fn() };
    const run = (version: string, prepareMxcChild?: () => Promise<ReturnType<typeof nativePluginLaunch>>) => {
      const entry = join(cwd, `plugin-${version}.js`);
      writeFileSync(entry, "module.exports = async () => ({ handlers: {} });");
      const manifest = { id: pluginId, name: pluginId, version, entry, description: "Fixture",
        requires: { hostProtocol: "5" }, tools: [] };
      const pluginDataDir = join(cwd, "data");
      const factory = createOutOfProcessPluginFactory({
        manifest,
        launch: { kind: "entry", entryPath: entry }, childEntryPath: bootstrap,
        registerSandboxEnvelope: () => registration,
        ...(prepareMxcChild ? { prepareMxcChild } : {}),
      });
      return runWithWindowsExtensionDesktopOwner("local", signal.signal, () => factory({
        pluginId, pluginRoot: cwd, hostRoot: cwd, pluginDataDir, pluginSocketDir: join(cwd, "sockets"),
        userHome: cwd, aveHome: cwd, config: {}, hostApi: createNoopHostApiForTests(pluginId, manifest, pluginDataDir),
      }));
    };
    return { run, registration };
  }

  it("blocks a host plugin-child successor after MXC fallback loses its startup report", async () => {
    const { run, registration } = pluginChildFixture("lost-plugin-fallback");
    runtime.spawnPluginChild.mockImplementation(async (spec: MxcConfinedChildSpec) => {
      spec.assertStillValid?.("create");
      throw new MxcProcessCleanupError("Fixture lost the startup report");
    });
    answer("yes", () => { runtime.ready = true; });
    await expect(run("1.0.0")).rejects.toBeInstanceOf(PluginChildTerminationUnverifiedError);
    expect(runtime.spawnPluginChild).toHaveBeenCalledOnce();
    expect(registration.quarantine).toHaveBeenCalledOnce();
    expect(registration.dispose).not.toHaveBeenCalled();

    runtime.ready = false;
    answer("yes");
    runtime.spawn.mockRejectedValue(new Error("Unexpected host create"));
    await expect(run("2.0.0")).rejects.toThrow("Trusted Windows extension start was refused");
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("blocks plugin-child activation replacement until the retiring child reports verified exit", async () => {
    const { run, registration } = pluginChildFixture("plugin-activation");
    const finish = deferred<void>();
    const retiring = deferred<void>();
    const completion = deferred<{ exitCode: number; timedOut: boolean }>();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const service = servePluginChild(consumePluginChildInput(stdin, stdout), stdout);
    let holdExit = false;
    const dispose = vi.fn(async () => {
      retiring.resolve();
      if (holdExit) await finish.promise;
      completion.resolve({ exitCode: 0, timedOut: false });
    });
    runtime.ready = true;
    runtime.spawnPluginChild.mockImplementation(async (spec: MxcConfinedChildSpec) => {
      spec.assertStillValid?.("create");
      return admittedMxcChild({
        id: 5, stdin, stdout, stderr: new PassThrough(), completion: completion.promise, dispose,
        diagnostics: { nodeVersion: "", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "" },
        startEvidence: undefined, fenceInput() {},
      });
    });

    const first = await run("1.0.0", async () => nativePluginLaunch());
    holdExit = true;
    try {
      runtime.ready = false;
      answer("yes");
      const createReplacement = vi.fn();
      runtime.spawn.mockImplementation(async (admission: { beforeCreate?: () => Promise<void>; assertCreate(): void }) => {
        await admission.beforeCreate?.();
        admission.assertCreate();
        createReplacement();
        const input = new PassThrough();
        const output = new PassThrough();
        const replacement = servePluginChild(consumePluginChildInput(input, output), output);
        const reported = deferred<{ kind: "verified"; code: number }>();
        return {
          pid: 6, stdin: input, stdout: output, stderr: new PassThrough(), exit: reported.promise,
          stop: async () => {
            replacement.hostGone();
            const verified = { kind: "verified", code: 0 } as const;
            reported.resolve(verified);
            return verified;
          },
        };
      });
      await expect(run("2.0.0")).rejects.toThrow("Trusted Windows extension start was refused");
      expect(dispose).not.toHaveBeenCalled();

      const stopped = Promise.resolve(first.stop?.());
      await Promise.race([retiring.promise, stopped]);
      try {
        expect(dispose).toHaveBeenCalledOnce();
        await expect(run("2.0.0")).rejects.toThrow("Trusted Windows extension start was refused");
        expect(createReplacement).not.toHaveBeenCalled();
      } finally {
        finish.resolve();
        await stopped;
      }

      const second = await run("2.0.0");
      try {
        expect(createReplacement).toHaveBeenCalledOnce();
        expect(registration.terminating).toHaveBeenCalledOnce();
        expect(dispose).toHaveBeenCalledOnce();
      } finally {
        await second.stop?.();
      }
    } finally {
      finish.resolve();
      await first.stop?.();
      service.hostGone();
    }
  });

  function hostJobFixture(onVerifiedExit = () => {}) {
    const outcome = { kind: "verified", code: 0 } as const;
    const exit = deferred<typeof outcome>();
    const stopping = deferred<void>();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const verifyExit = () => {
      onVerifiedExit();
      exit.resolve(outcome);
    };
    const stop = vi.fn(() => {
      stopping.resolve();
      return exit.promise;
    });
    return { job: { pid: 5, stdin, stdout, stderr: new PassThrough(), exit: exit.promise, stop }, stopping, verifyExit };
  }

  it.each(["MXC", "host"] as const)("blocks plugin-child host-to-%s activation until verified exit", async route => {
    const { run, registration } = pluginChildFixture(`plugin-host-to-${route.toLowerCase()}`);
    const incumbent = hostJobFixture(() => service.hostGone());
    const service = servePluginChild(consumePluginChildInput(incumbent.job.stdin, incumbent.job.stdout), incumbent.job.stdout);
    runtime.spawn.mockImplementationOnce(({ assertCreate }: { assertCreate(): void }) => {
      assertCreate();
      return incumbent.job;
    });
    answer("yes");
    const first = await run("1.0.0");
    const createReplacement = vi.fn();
    const replacement = hostJobFixture(() => replacementService.hostGone());
    const replacementService = servePluginChild(consumePluginChildInput(replacement.job.stdin, replacement.job.stdout), replacement.job.stdout);
    const finishReplacement = () => {
      createReplacement();
      replacement.job.stop.mockImplementation(() => {
        replacement.verifyExit();
        return replacement.job.exit;
      });
    };
    runtime.spawn.mockImplementation(({ assertCreate }: { assertCreate(): void }) => {
      assertCreate();
      finishReplacement();
      return replacement.job;
    });
    runtime.spawnPluginChild.mockImplementation(async (spec: MxcConfinedChildSpec) => {
      spec.assertStillValid?.("create");
      finishReplacement();
      return admittedMxcChild({
        id: 6, stdin: replacement.job.stdin, stdout: replacement.job.stdout, stderr: replacement.job.stderr,
        completion: replacement.job.exit.then(({ code }) => ({ exitCode: code, timedOut: false })),
        dispose: async () => { await replacement.job.stop(); },
        diagnostics: { nodeVersion: "", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "" },
        startEvidence: undefined, fenceInput() {},
      });
    });
    const replace = () => run("2.0.0", route === "MXC" ? async () => nativePluginLaunch() : undefined);
    try {
      runtime.ready = route === "MXC";
      await expect(replace()).rejects.toThrow("Trusted Windows extension start was refused");
      expect(createReplacement).not.toHaveBeenCalled();
      expect(incumbent.job.stop).not.toHaveBeenCalled();

      const stopped = Promise.resolve(first.stop?.());
      try {
        await Promise.race([incumbent.stopping.promise, stopped]);
        expect(incumbent.job.stop).toHaveBeenCalledOnce();
        expect(registration.terminating).toHaveBeenCalledOnce();
        await expect(replace()).rejects.toThrow("Trusted Windows extension start was refused");
        expect(createReplacement).not.toHaveBeenCalled();
      } finally {
        incumbent.verifyExit();
        await stopped;
      }

      const second = await replace();
      try {
        expect(createReplacement).toHaveBeenCalledOnce();
        expect(runtime.spawn).toHaveBeenCalledTimes(route === "host" ? 2 : 1);
        expect(runtime.spawnPluginChild).toHaveBeenCalledTimes(route === "MXC" ? 1 : 0);
      } finally {
        await second.stop?.();
      }
    } finally {
      incumbent.verifyExit();
      await first.stop?.();
      replacement.verifyExit();
    }
  });

  function pluginHookFixture(pluginId = "fixture") {
    const manager = new ScriptHookManager();
    const trust = new PluginHookTrustStore();
    vi.spyOn(trust, "isApproved").mockReturnValue(true);
    manager.registerGenerationLeaseSource(pluginId, async () => ({ release: () => {} }));
    const publish = (activationId: string, generationId = "installed", level = "strict", entryId = "pre",
      entries = [{ id: entryId, matcher: undefined as string | undefined }], args: string[] = []) => {
      manager.publishPluginGeneration([{
        owner: { pluginId, pluginVersion: "1.0.0", localId: "pre", fingerprint: "fixture", activationId, generationId },
        entries: entries.map(({ id, matcher }) => ({
          id, event: "pre", command: [command, ...args], configDir: cwd, env: { HOOK_LEVEL: level }, timeoutMs: 1000, source: "config",
          ...(matcher === undefined ? {} : { matcher }),
        })),
        confinement: { kind: "bundled", pluginId, dataDir: cwd, generationRoot: cwd },
        approvalDigest: "fixture",
      }], trust);
    };
    const run = (sessionId: string, desktopSessionId = sessionId, toolName = "fs_write") => runWithWindowsExtensionDesktopOwner(desktopSessionId, signal.signal,
      () => manager.runPreToolUse({ toolName, source: "builtin", category: "write", input: {}, sessionId, trustOrigin: "user-keyboard" }, { cwd }));
    publish("first activation");
    return { manager, publish, run };
  }

  it.each(["stdio MCP", "plugin hook"] as const)("holds a failed account %s attempt until direct-child close", async kind => {
    const child = Object.assign(new EventEmitter(), {
      pid: 1500, exitCode: null, signalCode: null, kill: vi.fn(),
    }) as unknown as ChildProcess;
    const id = "failed-account-start";
    const { run } = pluginHookFixture(id);
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(id, command)]));
    const start = () => kind === "plugin hook" ? run("local") : runWithWindowsExtensionDesktopOwner("local", signal.signal, () =>
      new McpClient({ id, transport: "stdio", command, cwd }, governance, new ToolRegistry(), unusedNetworkFetch)
        .connect().catch((error: Error) => ({ reason: error.message })));
    runtime.accountSelected = true;
    runtime.typedPlatformAbsence = false;
    runtime.accountGrant.mockImplementationOnce(async () => {
      runtime.accountSelected = false;
      return { assertAlive: () => {}, release: async () => {} };
    });
    runtime.accountSpawn.mockImplementationOnce(async (spec: ConfinedChildSpec) => {
      spec.assertStillValid?.("create");
      spec.onSpawn?.(child);
      return { child, confinement: runtime.accountSelected ? "windows-srt" : "unconfined" };
    });
    try {
      expect(await start()).toMatchObject({ reason: expect.stringContaining("came back unconfined") });
      runtime.typedPlatformAbsence = true;
      answer("yes");
      const create = vi.fn();
      runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
        admission.assertCreate();
        create();
        throw new Error("Fixture reached create");
      });
      expect(await start()).toMatchObject({ reason: expect.any(String) });
      expect(create).not.toHaveBeenCalled();
      child.emit("exit", 0, null);
      expect(await start()).toMatchObject({ reason: expect.any(String) });
      expect(create).not.toHaveBeenCalled();
      child.emit("close", 0, null);
      expect(await start()).toMatchObject({ reason: expect.stringContaining("Fixture reached create") });
      expect(create).toHaveBeenCalledOnce();
    } finally {
      child.emit("close", 0, null);
      runtime.typedPlatformAbsence = true;
    }
  });

  it.each(["MXC", "host"] as const)("blocks plugin-hook host-to-%s activation until verified exit", async route => {
    const pluginId = `hook-host-to-${route.toLowerCase()}`;
    const { manager, run, publish } = pluginHookFixture(pluginId);
    const incumbent = hostJobFixture();
    const started = deferred<void>();
    incumbent.job.stdin.once("data", () => started.resolve());
    runtime.spawn.mockImplementationOnce(({ assertCreate }: { assertCreate(): void }) => {
      assertCreate();
      return incumbent.job;
    });
    answer("yes");
    const first = run("first session");
    const createReplacement = vi.fn();
    runtime.spawn.mockImplementation(({ assertCreate }: { assertCreate(): void }) => {
      assertCreate();
      createReplacement();
      const replacement = hostJobFixture();
      replacement.job.stdout.end("{}");
      replacement.verifyExit();
      return replacement.job;
    });
    runtime.spawnHolder.mockImplementation(({ assertStillValid }: { assertStillValid(phase: "create"): void }) => {
      assertStillValid("create");
      createReplacement();
      const stdout = new PassThrough();
      stdout.end("{}");
      return { confinement: "windows-mxc", release: async () => {},
        process: { stdin: new PassThrough(), stdout, stderr: new PassThrough(),
          completion: Promise.resolve({ exitCode: 0, timedOut: false }) } };
    });
    try {
      await Promise.race([started.promise, first]);
      expect(runtime.spawn).toHaveBeenCalledOnce();
      runtime.ready = route === "MXC";
      publish("second activation", "second generation", "changed", "PreToolUse#1.0", undefined, ["--changed"]);
      manager.removePluginGeneration(pluginId, "first activation");
      await expect(run("second session")).resolves.toMatchObject({
        decision: "deny", reason: expect.stringContaining("Trusted Windows extension start was refused"),
      });
      expect(createReplacement).not.toHaveBeenCalled();
      expect(incumbent.job.stop).not.toHaveBeenCalled();

      incumbent.job.stdout.end("{}");
      incumbent.verifyExit();
      await expect(first).resolves.toMatchObject({ decision: "allow" });
      await expect(run("second session")).resolves.toMatchObject({ decision: "allow" });
      expect(createReplacement).toHaveBeenCalledOnce();
      expect(runtime.spawn).toHaveBeenCalledTimes(route === "host" ? 2 : 1);
      expect(runtime.spawnHolder).toHaveBeenCalledTimes(route === "MXC" ? 1 : 0);
      expect(incumbent.job.stop).toHaveBeenCalledOnce();
    } finally {
      incumbent.job.stdout.end();
      incumbent.verifyExit();
      await first;
    }
  });

  it.each(["live", "pending", "MXC"] as const)("applies the plugin and event concurrency limit with a %s hook", async phase => {
    const { manager, publish, run } = pluginHookFixture("distinct-hook-matchers");
    publish("matching hooks", "installed", "strict", "pre", [
      { id: "PreToolUse#0.0", matcher: "fs_write" },
      { id: "PreToolUse#1.0", matcher: "fs_read" },
    ]);
    manager.removePluginGeneration("distinct-hook-matchers", "first activation");
    const incumbent = hostJobFixture();
    const started = deferred<void>();
    incumbent.job.stdin.once("data", () => started.resolve());
    const secondCreated = vi.fn();
    const create = ({ assertCreate }: { assertCreate(): void }) => {
      assertCreate();
      return incumbent.job;
    };
    const createSecond = ({ assertCreate }: { assertCreate(): void }) => {
      assertCreate();
      secondCreated();
      const second = hostJobFixture();
      second.job.stdout.end("{}");
      second.verifyExit();
      return second.job;
    };
    if (phase === "MXC") {
      runtime.ready = true;
      const holder = (job: ReturnType<typeof hostJobFixture>["job"]) => ({
        confinement: "windows-mxc", release: async () => {},
        process: { ...job, completion: job.exit.then(({ code }) => ({ exitCode: code, timedOut: false })) },
      });
      const fromSpec = (spec: { assertStillValid(phase: "create"): void }) => ({ assertCreate: () => spec.assertStillValid("create") });
      runtime.spawnHolder.mockImplementationOnce(spec => holder(create(fromSpec(spec))))
        .mockImplementationOnce(spec => holder(createSecond(fromSpec(spec))));
    } else {
      runtime.spawn.mockImplementationOnce(create).mockImplementationOnce(createSecond);
    }
    const cardDone = deferred<void>();
    const secondCard = deferred<"second card">();
    let cardCount = 0;
    if (phase === "pending") {
      setExtensionStartAsker({
        ask: async ([request]) => {
          if (!request) throw new Error("Expected hook card");
          if (++cardCount === 1) started.resolve();
          else secondCard.resolve("second card");
          await cardDone.promise;
          return new Map([[request.key, "no"]]);
        },
        notify: () => {},
      });
    } else {
      answer("yes");
    }

    const first = run("write session");
    const earlySettlement = () => { throw new Error("First hook settled before its job was live"); };
    try {
      await Promise.race([started.promise, first.then(earlySettlement, earlySettlement)]);
      const second = run("read session", "read session", "fs_read");
      if (phase === "pending") {
        await expect(Promise.race([second, secondCard.promise])).resolves.toMatchObject({ decision: "deny" });
      } else {
        await expect(second).resolves.toMatchObject({ decision: phase === "MXC" ? "allow" : "deny" });
      }
      expect(secondCreated).toHaveBeenCalledTimes(phase === "MXC" ? 1 : 0);
      expect(incumbent.job.stop).not.toHaveBeenCalled();
    } finally {
      cardDone.resolve();
      incumbent.job.stdout.end("{}");
      incumbent.verifyExit();
      await first;
    }
  });

  it("keeps a reordered hook quarantined after a trusted job loses the exit report", async () => {
    const { run, publish } = pluginHookFixture("lost-hook-exit");
    answer("yes");
    const stop = vi.fn(async () => ({ kind: "unconfirmed" as const }));
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      return { pid: 5, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exit: stop(), stop };
    });

    await expect(run("first session")).resolves.toMatchObject({ decision: "deny", reason: expect.stringContaining("unverified") });
    expect(runtime.spawn).toHaveBeenCalledOnce();

    runtime.ready = true;
    publish("replacement activation", "replacement generation", "strict", "PreToolUse#1.0");
    runtime.spawnHolder.mockRejectedValue(new Error("Unexpected MXC hook start"));
    await expect(run("second session")).resolves.toMatchObject({ decision: "deny" });
    expect(runtime.spawnHolder.mock.calls).toHaveLength(0);
  });

  it("refuses a new hook activation until the incumbent holder releases exactly once", async () => {
    const pluginId = "hook-activation";
    const { manager, run, publish } = pluginHookFixture(pluginId);
    const started = deferred<void>();
    const retiring = deferred<void>();
    const verifyExit = deferred<void>();
    const completion = deferred<{ exitCode: number; timedOut: boolean }>();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdin.once("data", () => started.resolve());
    const release = vi.fn(async () => {
      retiring.resolve();
      await verifyExit.promise;
    });
    runtime.ready = true;
    runtime.spawnHolder.mockImplementation(async (spec: { assertStillValid(phase: "create"): void }) => {
      spec.assertStillValid("create");
      return { confinement: "windows-mxc", release,
        process: { stdin, stdout, stderr: new PassThrough(), completion: completion.promise } };
    });
    const first = run("first session");
    try {
      await Promise.race([started.promise, first]);
      expect(runtime.spawnHolder).toHaveBeenCalledOnce();
      runtime.ready = false;
      publish("second activation", "second generation", "strict", "PreToolUse#1.0");
      manager.removePluginGeneration(pluginId, "first activation");
      answer("yes");
      const verified = { kind: "verified", code: 0 } as const;
      const stop = vi.fn(async () => verified);
      runtime.spawn.mockImplementation(async (admission: { beforeCreate?: () => Promise<void>; assertCreate(): void }) => {
        await admission.beforeCreate?.();
        admission.assertCreate();
        const output = new PassThrough();
        output.end("{}");
        return { pid: 6, stdin: new PassThrough(), stdout: output, stderr: new PassThrough(), exit: Promise.resolve(verified), stop };
      });
      const refused = { decision: "deny", reason: expect.stringContaining("Trusted Windows extension start was refused") };
      await expect(run("second session")).resolves.toMatchObject(refused);
      expect(release).not.toHaveBeenCalled();

      stdout.end("{}");
      completion.resolve({ exitCode: 0, timedOut: false });
      await Promise.race([retiring.promise, first]);
      expect(release).toHaveBeenCalledOnce();
      await expect(run("second session")).resolves.toMatchObject(refused);
      expect(runtime.spawn).not.toHaveBeenCalled();

      verifyExit.resolve();
      await expect(first).resolves.toMatchObject({ decision: "allow" });
      await expect(run("second session")).resolves.toMatchObject({ decision: "allow" });
      expect(runtime.spawn).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      stdout.end();
      completion.resolve({ exitCode: 0, timedOut: false });
      verifyExit.resolve();
      await first;
    }
  });

  it.each([
    { route: "trusted", successor: "trusted", closing: false, verified: true, backendChanged: false },
    { route: "trusted", successor: "mxc", closing: false, verified: true, backendChanged: false },
    { route: "mxc", successor: "trusted", closing: false, verified: true, backendChanged: false },
    { route: "mxc", successor: "trusted", closing: true, verified: true, backendChanged: false },
    { route: "mxc", successor: "trusted", closing: true, verified: false, backendChanged: false },
    { route: "mxc", successor: "trusted", closing: false, verified: true, backendChanged: true },
  ])("gates bundled MCP handoff across activations from $route to $successor (closing=$closing, verified=$verified, backendChanged=$backendChanged)", async ({ route, successor, closing, verified, backendChanged }) => {
    runtime.realEvidence = true;
    const pluginId = `mcp-handoff-${route}-${successor}-${closing}-${verified}`;
    const project = (activationId: string) => prepareBundledMcpProjection({
      pluginId, pluginVersion: "1.0.0", generationId: "a".repeat(64), activationId, localId: "notes", fingerprint: "b".repeat(64),
    }, { transport: "stdio", command, cwd }, "d".repeat(64));
    const first = project("first");
    const second = project("second");
    expect(first.serverId).not.toBe(second.serverId);
    const manager = new McpManager(new McpGovernance(join(cwd, "policy.json")), new ToolRegistry(),
      unusedNetworkFetch, join(cwd, "servers.json"));
    const trust = new PluginMcpTrustStore(join(cwd, "trust.json"));
    trust.approve(first);
    const prepare = (projection: typeof first) => runWithWindowsExtensionDesktopOwner("local", signal.signal,
      () => manager.prepareBundledGeneration({ pluginId, generationId: projection.owner.activationId }, [projection], trust));
    const calls: string[] = [];
    const stopping = deferred<void>();
    const startingReplacement = deferred<void>();
    const verifyExit = deferred<void>();
    answer("yes");
    const create = (incumbent: boolean) => {
      calls.push(incumbent ? "create incumbent" : "create replacement");
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const result = { kind: "verified", code: 0 } as const;
      const exit = deferred<typeof result>();
      stdin.on("data", (chunk: Buffer) => {
        const { id, method } = JSON.parse(chunk.toString());
        if (id === undefined) return;
        const response = method === "initialize"
          ? { result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } }
          : method === "tools/list" ? { result: { tools: [] } }
            : { error: { code: -32601, message: "Method not found" } };
        queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...response })}\n`));
      });
      const stop = async () => {
        if (incumbent) {
          calls.push("stop incumbent");
          stopping.resolve();
          await verifyExit.promise;
          if (backendChanged) runtime.helperIdentity = "replacement helper";
          calls.push(verified ? "verify incumbent exit" : "lose incumbent exit report");
        }
        if (!incumbent || verified) exit.resolve(result);
        return result;
      };
      return { pid: 1, stdin, stdout, stderr: new PassThrough(), exit: exit.promise, stop };
    };
    runtime.ready = route === "mxc";
    runtime.spawnHolder.mockImplementation(async ({ beforeCreate, assertStillValid }: {
      beforeCreate?: () => Promise<void>;
      assertStillValid(phase: "create"): void;
    }) => {
      await beforeCreate?.();
      assertStillValid("create");
      const incumbent = calls.length === 0;
      const target = create(incumbent);
      return {
        confinement: "windows-mxc",
        process: { ...target, completion: target.exit.then(({ code }) => ({ exitCode: code, timedOut: false })) },
        release: async () => {
          await target.stop();
          if (incumbent && !verified) throw new MxcProcessCleanupError("Fixture exit was not confirmed");
        },
      };
    });
    runtime.spawn.mockImplementation(async (admission: { beforeCreate?: () => Promise<void>; assertCreate(): void }) => {
      if (calls.length > 0) startingReplacement.resolve();
      await admission.beforeCreate?.();
      admission.assertCreate();
      return create(calls.length === 0);
    });

    const initial = await prepare(first);
    expect(initial.degraded).toEqual([]);
    expect(initial.records).toHaveLength(1);
    manager.publishBundledGeneration(initial);
    expect(isMcpServerWrapped(first.serverId)).toBe(route === "mxc");
    runtime.ready = successor === "mxc";
    const retirement = closing ? manager.disconnectBundledGeneration(pluginId, "first") : undefined;
    await retirement;
    try {
      const replacement = prepare(second);
      let prepared: Awaited<typeof replacement>;
      try {
        await Promise.race([closing ? startingReplacement.promise : stopping.promise, replacement]);
        if (closing) await new Promise<void>(resolve => setImmediate(resolve));
        expect(calls).toEqual(["create incumbent", "stop incumbent"]);
      } finally {
        verifyExit.resolve();
        prepared = await replacement;
        manager.publishBundledGeneration(prepared);
      }
      if (verified) expect(isMcpServerWrapped(first.serverId)).toBe(false);
      if (backendChanged) {
        expect(prepared.records).toEqual([]);
        expect(prepared.degraded).toHaveLength(1);
        expect(calls).toEqual(["create incumbent", "stop incumbent", "verify incumbent exit"]);
      } else if (verified) {
        expect(prepared.degraded).toEqual([]);
        expect(prepared.records.map(record => record.projection.serverId)).toEqual([second.serverId]);
        expect(calls).toEqual(["create incumbent", "stop incumbent", "verify incumbent exit", "create replacement"]);
        if (successor === "mxc") {
          expect(runtime.spawn).toHaveBeenCalledOnce();
          expect(runtime.spawnHolder).toHaveBeenCalledOnce();
        }
      } else {
        expect(prepared.records).toEqual([]);
        expect(prepared.degraded).toHaveLength(1);
        expect(calls).toEqual(["create incumbent", "stop incumbent", "lose incumbent exit report"]);
        const retry = await prepare(project("third"));
        expect(retry.records).toEqual([]);
        await manager.discardBundledGeneration(retry);
        expect(calls).toEqual(["create incumbent", "stop incumbent", "lose incumbent exit report"]);

        runtime.ready = true;
        const sameRuntime = await prepare(first);
        try {
          expect(sameRuntime.records).toEqual([]);
          expect(sameRuntime.degraded[0]?.message).toContain("holder-quarantined");
          expect(runtime.spawnHolder).toHaveBeenCalledOnce();
        } finally {
          await manager.discardBundledGeneration(sameRuntime);
        }

        const fresh = project("fourth");
        expect(fresh.serverId).not.toBe(first.serverId);
        const freshRuntime = await prepare(fresh);
        try {
          expect(freshRuntime.degraded).toEqual([]);
          expect(freshRuntime.records.map(record => record.projection.serverId)).toEqual([fresh.serverId]);
          expect(calls).toEqual(["create incumbent", "stop incumbent", "lose incumbent exit report", "create replacement"]);
        } finally {
          await manager.discardBundledGeneration(freshRuntime);
        }
      }
    } finally {
      verifyExit.resolve();
      await manager.disconnectBundledGeneration(pluginId, "second");
      await manager.disconnectBundledGeneration(pluginId, "first");
    }
  });

  it.each(["ordinary MXC", "MXC fallback from a host offer"] as const)("checks live bundled approval at create only for the host admission flow (%s)", async route => {
    const fallback = route !== "ordinary MXC";
    const pluginId = fallback ? "host-fallback-policy" : "ordinary-mxc-policy";
    const projection = prepareBundledMcpProjection({
      pluginId, pluginVersion: "1.0.0", generationId: "a".repeat(64), activationId: "first",
      localId: "notes", fingerprint: "b".repeat(64),
    }, { transport: "stdio", command, cwd }, "d".repeat(64));
    const policyPath = join(cwd, "policy.json");
    const policy = buildPolicy([]);
    writeFileSync(policyPath, JSON.stringify({ ...policy, bundledServers: [projection.approval.bundled] }));
    const governance = new McpGovernance(policyPath);
    expect(governance.policyFingerprintApproval(projection.approval)).not.toBeNull();
    const manager = new McpManager(governance, new ToolRegistry(), unusedNetworkFetch, join(cwd, "servers.json"));
    const trust = new PluginMcpTrustStore(join(cwd, "trust.json"));
    const create = vi.fn();
    runtime.ready = !fallback;
    answer("yes", () => { runtime.ready = true; });
    runtime.spawnHolder.mockImplementation(async ({ assertStillValid }: {
      assertStillValid(phase: "prepare" | "create"): void;
    }) => {
      assertStillValid("prepare");
      writeFileSync(policyPath, JSON.stringify(policy));
      expect(governance.reloadPolicy()).toEqual([]);
      expect(governance.policyFingerprintApproval(projection.approval)).toBeNull();
      assertStillValid("create");
      create();
      throw new Error("Fixture reached MXC create");
    });

    const prepared = await runWithWindowsExtensionDesktopOwner("local", signal.signal,
      () => manager.prepareBundledGeneration({ pluginId, generationId: "first" }, [projection], trust));
    try {
      expect(runtime.spawnHolder).toHaveBeenCalledOnce();
      expect(runtime.spawn).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(fallback ? 0 : 1);
      expect(prepared.records).toEqual([]);
      expect(prepared.degraded[0]?.message).toContain(fallback ? "approval not admitted by policy" : "Fixture reached MXC create");
    } finally {
      await manager.discardBundledGeneration(prepared);
    }
  });

  it.each(["the first-start card", "MXC fallback preparation"])("creates no target when the bundled API key is cleared during %s", async phase => {
    const fallback = phase === "MXC fallback preparation";
    const ref = { kind: "plugin", name: fallback ? "fallback-mcp-credential" : "trusted-mcp-credential" } as const;
    const serverName = "notes";
    const declaration = { transport: "stdio", command, cwd, auth: "api-key", apiKeyEnv: "FIXTURE_TOKEN" } as const;
    const projection = prepareBundledMcpProjection({
      pluginId: ref.name, pluginVersion: "1.0.0", generationId: "a".repeat(64), activationId: "first", localId: serverName,
      fingerprint: "b".repeat(64),
    }, declaration, "d".repeat(64));
    let credential: string | null = "fixture-key";
    const manager = new McpManager(new McpGovernance(join(cwd, "policy.json")), new ToolRegistry(),
      unusedNetworkFetch, join(cwd, "servers.json"), undefined, undefined, {
        getSecret: async () => credential, setSecret: async () => {}, deleteSecret: async () => { credential = null; },
      });
    manager.registerBundledCredentialSource(ref.kind, {
      list: () => [{ ...declaration, packageName: ref.name, serverName }],
      installedPackages: async () => new Set([ref.name]), reconnect: async () => {},
    });
    const trust = new PluginMcpTrustStore(join(cwd, "trust.json"));
    trust.approve(projection);
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { beforeCreate?: () => Promise<void>; assertCreate(): void }) => {
      await admission.beforeCreate?.();
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });
    runtime.spawnHolder.mockImplementation(async (admission: {
      holderEnv: Record<string, string>; assertStillValid(phase: "prepare" | "create"): void;
    }) => {
      expect(admission.holderEnv.FIXTURE_TOKEN).toBe("fixture-key");
      admission.assertStillValid("prepare");
      await manager.clearBundledApiKey(ref, serverName);
      admission.assertStillValid("create");
      create();
      throw new Error("Fixture reached MXC create");
    });
    const key = mcpStdioStartKey(projection.serverId);
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(async ([request]) => {
      if (fallback) runtime.ready = true;
      else await manager.clearBundledApiKey(ref, serverName);
      return new Map([[request!.key, "yes"]]);
    });
    setExtensionStartAsker({ ask, notify: () => {} });

    try {
      const prepared = await manager.prepareBundledGeneration({ pluginId: ref.name, generationId: "first" }, [projection], trust);
      expect(prepared.records).toEqual([]);
      manager.publishBundledGeneration(prepared);
      expect(listPendingExtensionStarts()).toMatchObject([{ key, state: "pending" }]);
      await runWithWindowsExtensionDesktopOwner("local", signal.signal,
        () => settlePendingExtensionStarts({ sessionId: "local", attended: true }));
      expect(ask).toHaveBeenCalledOnce();
      expect(runtime.spawnHolder).toHaveBeenCalledTimes(fallback ? 1 : 0);
      expect(credential).toBeNull();
      expect(create).not.toHaveBeenCalled();
    } finally {
      await manager.disconnectBundledGeneration(ref.name, "first");
    }
  });

  it("refuses a bundled MCP start until both overlapping credential writers finish", async () => {
    const ref = { kind: "plugin", name: "overlapping-mcp-writers" } as const;
    const serverName = "notes";
    const declaration = { transport: "stdio", command, cwd, auth: "api-key", apiKeyEnv: "FIXTURE_TOKEN" } as const;
    const firstEntered = deferred<void>();
    const secondEntered = deferred<void>();
    const finishFirst = deferred<void>();
    const finishSecond = deferred<void>();
    let credential = "original-key";
    const secrets = {
      getSecret: async () => credential,
      setSecret: async (_key: string, value: string) => {
        if (value === "first-key") {
          firstEntered.resolve();
          await finishFirst.promise;
        } else {
          secondEntered.resolve();
          await finishSecond.promise;
        }
        credential = value;
      },
      deleteSecret: async () => {},
    };
    const makeManager = (name: string) => {
      const manager = new McpManager(new McpGovernance(join(cwd, "policy.json")), new ToolRegistry(),
        unusedNetworkFetch, join(cwd, name + ".json"), undefined, undefined, secrets);
      manager.registerBundledCredentialSource(ref.kind, {
        list: () => [{ ...declaration, packageName: ref.name, serverName }],
        installedPackages: async () => new Set([ref.name]), reconnect: async () => {},
      });
      return manager;
    };
    const reader = makeManager("reader");
    const first = makeManager("first").setBundledApiKey(ref, serverName, "first-key");
    const second = makeManager("second").setBundledApiKey(ref, serverName, "second-key");
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { beforeCreate?: () => Promise<void>; assertCreate(): void }) => {
      await admission.beforeCreate?.();
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });
    answer("yes");
    const prepare = (activationId: string) => {
      const projection = prepareBundledMcpProjection({
        pluginId: ref.name, pluginVersion: "1.0.0", generationId: "a".repeat(64), activationId,
        localId: serverName, fingerprint: "b".repeat(64),
      }, declaration, "d".repeat(64));
      const trust = new PluginMcpTrustStore(join(cwd, "trust.json"));
      trust.approve(projection);
      return runWithWindowsExtensionDesktopOwner("local", signal.signal, () =>
        reader.prepareBundledGeneration({ pluginId: ref.name, generationId: activationId }, [projection], trust));
    };
    try {
      await Promise.all([firstEntered.promise, secondEntered.promise]);
      finishFirst.resolve();
      await first;
      expect(credential).toBe("first-key");
      await prepare("while-writing");
      expect(create).not.toHaveBeenCalled();

      finishSecond.resolve();
      await second;
      expect(credential).toBe("second-key");
      await prepare("after-writing");
      expect(create).toHaveBeenCalledOnce();
    } finally {
      finishFirst.resolve();
      finishSecond.resolve();
      await Promise.allSettled([first, second]);
    }
  });

  it("blocks MXC for a new bundled MCP activation after the trusted startup report is lost", async () => {
    const pluginId = "lost-mcp-start";
    const project = (activationId: string) => prepareBundledMcpProjection({
      pluginId, pluginVersion: "1.0.0", generationId: "a".repeat(64), activationId, localId: "notes", fingerprint: "b".repeat(64),
    }, { transport: "stdio", command, cwd }, "d".repeat(64));
    const first = project("first");
    const second = project("second");
    expect(first.serverId).not.toBe(second.serverId);
    const manager = new McpManager(new McpGovernance(join(cwd, "policy.json")), new ToolRegistry(),
      unusedNetworkFetch, join(cwd, "servers.json"));
    const trust = new PluginMcpTrustStore(join(cwd, "trust.json"));
    trust.approve(first);
    const prepare = (projection: typeof first) => runWithWindowsExtensionDesktopOwner("local", signal.signal,
      () => manager.prepareBundledGeneration({ pluginId, generationId: projection.owner.activationId }, [projection], trust));
    answer("yes");
    runtime.spawn.mockImplementationOnce(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      throw new MxcProcessCleanupError("Windows extension job cleanup was not confirmed");
    });

    manager.publishBundledGeneration(await prepare(first));
    expect(runtime.spawn).toHaveBeenCalledOnce();

    try {
      runtime.ready = true;
      runtime.spawnHolder.mockRejectedValue(new Error("Unexpected MXC MCP start"));
      await manager.discardBundledGeneration(await prepare(second));
      expect(runtime.spawnHolder.mock.calls).toHaveLength(0);
    } finally {
      await manager.disconnectBundledGeneration(pluginId, "first");
    }
  });

  it("audits a stable component identifier on each trusted hook launch", async () => {
    const { run, publish } = pluginHookFixture();
    const other = pluginHookFixture("another-hook-owner");
    answer("yes");
    const log = vi.spyOn(permissionLog, "logPermissionEvent");
    const stop = async () => ({ kind: "verified" as const, code: 0 });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      return { pid: 5, stdin: new PassThrough(), stdout: new PassThrough().end(), stderr: new PassThrough().end(),
        exit: stop(), stop };
    });

    try {
      await run("first session");
      publish("new activation");
      await run("second session");
      await other.run("second session");
      const launches = log.mock.calls.filter(([event, fields]) => event === "windows_extension_launch"
        && fields.componentKind === "plugin-hook" && fields.disposition === "started");
      expect(launches).toHaveLength(3);
      const components = launches.map(([, fields]) => fields.component);
      expect(components[0]).toEqual(expect.stringMatching(/^[a-zA-Z0-9_-]+$/u));
      expect(permissionLog.permissionLogId(components[0])).toBe(components[0]);
      expect(components[1]).toBe(components[0]);
      expect(components[2]).toEqual(expect.stringMatching(/^[a-zA-Z0-9_-]+$/u));
      expect(components[2]).not.toBe(components[0]);
      expect(launches.every(([, fields]) => fields.isolation === "unconfined")).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it("reuses hook trust for a new session and activation of the same installed generation", async () => {
    const { publish, run } = pluginHookFixture();
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementationOnce(async ([request]) => new Map([[request!.key, "trust-definition"]]))
      .mockImplementation(async ([request]) => new Map([[request!.key, "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      throw new Error("Fixture completed authorization");
    });

    await expect(run("first session")).resolves.toMatchObject({ reason: expect.stringContaining("Fixture completed authorization") });
    await expect(run("new session")).resolves.toMatchObject({ reason: expect.stringContaining("Fixture completed authorization") });
    publish("new activation");
    await expect(run("new session")).resolves.toMatchObject({ reason: expect.stringContaining("Fixture completed authorization") });
    expect(ask).toHaveBeenCalledOnce();
    expect(runtime.spawn.mock.calls.map(([launch]) => launch.environment.AVE_HOOK_SESSION_ID))
      .toEqual(["first session", "new session", "new session"]);

    publish("new activation", "installed", "changed");
    await run("new session");
    publish("new activation", "replacement");
    await run("new session");
    expect(ask).toHaveBeenCalledTimes(3);
    expect(runtime.spawn).toHaveBeenCalledTimes(3);
  });

  it.each(["retired activation", "different desktop session"] as const)("refuses a hook start with a %s", async stale => {
    const { manager, run } = pluginHookFixture();
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementation(async ([request]) => new Map([[request!.key, "yes"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      if (stale === "retired activation") manager.removePluginGeneration("fixture", "first activation");
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });

    await run("first session", stale === "different desktop session" ? "other session" : undefined);
    expect(create).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(stale === "retired activation" ? 1 : 0);
  });

  it.each(["already denied", "denied during Run once", "denied during Trust"] as const)(
    "sends zero create instructions for a flagged interpreter script that is %s",
    async state => {
      const image = join(cwd, "node.exe");
      const script = join(cwd, "server.js");
      writeFileSync(image, "fixture image");
      writeFileSync(script, "fixture script");
      if (state === "already denied") runtime.deniedPaths = [script];
      const create = vi.fn();
      runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
        admission.assertCreate();
        create();
        throw new Error("Fixture reached create");
      });
      const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
        .mockImplementation(async ([request]) => {
          runtime.deniedPaths = [script];
          return new Map([[request!.key, state === "denied during Trust" ? "trust-definition" : "yes"]]);
        });
      setExtensionStartAsker({ ask, notify: () => {} });

      await expect(begin({ ...input(), command: image, args: ["--no-warnings", "server.js"] })).rejects.toThrow();
      expect(create).not.toHaveBeenCalled();
      expect(ask).toHaveBeenCalledTimes(state === "already denied" ? 0 : 1);
      expect(runtime.revisions.size).toBe(0);
    },
  );

  it.each([
    { args: ["--stack-trace-limit=20", "server.js"], denied: true },
    { args: ["missing.js"], denied: false },
    { args: ["--eval", "42"], denied: false },
    { args: ["--require", "loader", "server.js"], denied: false },
    { args: ["missing.js"], denied: false, image: "node22.exe" },
  ])("refuses an unresolved aliased interpreter entry ($args, $image)", async ({ args, denied, image = "node.exe" }) => {
    const target = join(cwd, image);
    writeFileSync(target, "interpreter image");
    runtime.imageAlias = { path: command, target };
    if (denied) {
      const script = join(cwd, "server.js");
      writeFileSync(script, "fixture script");
      runtime.deniedPaths = [script];
    }
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementation(async ([request]) => new Map([[request!.key, "yes"]]));
    setExtensionStartAsker({ ask, notify: () => {} });

    const failure: unknown = await begin({ ...input(), args }).catch((error: unknown) => error);
    expect(create).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(failure).toMatchObject({ code: "mcp-entry-script-unidentified" });
  });

  it.each([
    ["server.exe", []],
    ["server.exe", ["--mode", "read"]],
    ["node.exe", ["server.js"]],
    ["python3.exe", ["-B", "-u", "server.js"]],
    ["ruby.exe", ["-w", "server.js"]],
    ["pwsh.exe", ["-NoProfile", "-File:server.js"]],
  ] as const)("offers exact trust for %s %j", async (name, args) => {
    writeFileSync(join(cwd, "server.js"), "script");
    const image = join(cwd, name);
    writeFileSync(image, "image");
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementation(async ([request]) => new Map([[request!.key, "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });

    await expect(begin({ ...input(), command: image, args: [...args] })).rejects.toThrow();
    expect(ask).toHaveBeenCalledOnce();
  });

  function fixtureInvocation(image = command, argv: readonly string[] = [], environment: Readonly<Record<string, string>> = {}) {
    return { image: captureWindowsLaunchFile(image), cwd: captureWindowsLaunchPath(cwd, "dir"), argv, environment };
  }

  function setupProtectedNameLimitation() {
    runtime.ready = true;
    runtime.resourcePath = cwd;
    const supervisor = join(cwd, "app.asar", "dist", "src", "main", "mxc-extension-supervisor.js");
    mkdirSync(join(cwd, "app.asar.unpacked", "node_modules"), { recursive: true });
    mkdirSync(join(supervisor, ".."), { recursive: true });
    writeFileSync(supervisor, "fixture supervisor");
    const deny = join(cwd, ".ave", "commands");
    const limitation = new MxcProtectedNameLimitationError(new MxcWritableDenyAncestorError(deny, cwd), [
      { denied: deny, grant: cwd, kind: "required-protected-name", denyRows: [], identities: [] },
    ], getWindowsContainerBackendLossEpoch());
    startMxc.mockImplementation(async retain => {
      retain?.({ invocation: fixtureInvocation(), assertCurrent: assertMxcSupervisorPayloadStatic, release: async () => {} });
      throw limitation;
    });
    return limitation;
  }

  it.each(["protected-name", "external-image"])("writes no AVJC when the MCP image resolved on PATH changes during %s approval", async cause => {
    const limitation = setupProtectedNameLimitation();
    const firstDirectory = join(cwd, "first");
    const approvedDirectory = join(cwd, "approved");
    mkdirSync(firstDirectory);
    mkdirSync(approvedDirectory);
    const name = cause === "external-image" ? "node.exe" : "fixture-server.exe";
    const approvedImage = join(approvedDirectory, name);
    const otherImage = join(firstDirectory, name);
    writeFileSync(approvedImage, "first fixture image");
    vi.stubEnv("PATH", [firstDirectory, approvedDirectory].join(";"));
    const resolved: string[] = [];
    const assertCurrent = vi.fn((holderCommand: string, environment: Readonly<Record<string, string>>, image: string) => {
      expect(resolveHostProgram(holderCommand, environment)).toBe(image);
    });
    runtime.spawnHolder.mockImplementation(async (holder: {
      command: string;
      args: readonly string[];
      baseEnv: Readonly<Record<string, string>>;
      allowExternalImageLimitation?: boolean;
      retainProtectedNameProof?: (proof: MxcProtectedNameProof) => void;
    }) => {
      const image = resolveHostProgram(holder.command, holder.baseEnv);
      resolved.push(image);
      holder.retainProtectedNameProof?.({
        invocation: fixtureInvocation(image, holder.args, holder.baseEnv),
        assertCurrent: () => { assertCurrent(holder.command, holder.baseEnv, image); },
        release: async () => {},
      });
      if (cause === "protected-name") throw limitation;
      if (!holder.allowExternalImageLimitation) throw new MxcImagePathUnverifiedError();
      throw new MxcExternalImageLimitationError(image, getWindowsContainerBackendLossEpoch());
    });
    setExtensionStartAsker({
      ask: async ([request]) => {
        expect(request?.trustedWindows?.command).toBe(approvedImage);
        if (cause === "external-image") expect(request?.trustedWindows?.reason).toBe("image-path-unverified");
        if (cause === "protected-name") writeFileSync(otherImage, "second fixture image");
        return new Map([[request!.key, "yes"]]);
      },
      notify: () => {},
    });
    const writeAvjc = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      if (cause === "external-image") writeFileSync(otherImage, "second fixture image");
      admission.assertCreate();
      writeAvjc("AVJC");
      throw new Error("Fixture reached create");
    });
    const id = "protected-name-path-change";
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(id, name)]));
    const script = join(cwd, "server.js");
    writeFileSync(script, "fixture script");
    const client = new McpClient({ id, transport: "stdio", command: name, cwd, args: cause === "external-image" ? [script] : [] },
      governance, new ToolRegistry(), unusedNetworkFetch);

    const failure = await runWithWindowsExtensionDesktopOwner("local", signal.signal, () => client.connect()).catch((error: unknown) => error);
    expect(resolved).toEqual([approvedImage, cause === "protected-name" ? otherImage : approvedImage]);
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(writeAvjc).not.toHaveBeenCalled();
    if (cause === "external-image") expect(assertCurrent).toHaveBeenCalledOnce();
    else expect(failure).toMatchObject({ message: "Trusted Windows extension start was refused" });
  });

  it("keeps the ordinary system node.exe refusal for headless MCP", async () => {
    setupProtectedNameLimitation();
    const image = join(cwd, "node.exe");
    writeFileSync(image, "fixture image");
    vi.stubEnv("PATH", cwd);
    runtime.spawnHolder.mockImplementationOnce(async (holder: { allowExternalImageLimitation?: boolean }) => {
      if (holder.allowExternalImageLimitation) throw new MxcExternalImageLimitationError(image, getWindowsContainerBackendLossEpoch());
      throw new MxcImagePathUnverifiedError();
    });
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });
    const id = "headless-system-node";
    const name = "node.exe";
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(id, name)]));
    const client = new McpClient({ id, transport: "stdio", command: name, cwd }, governance, new ToolRegistry(), unusedNetworkFetch);
    const failure = await runWithWindowsExtensionDesktopOwner("local", signal.signal, () =>
      turnExtensionPolicyContext.run({ allowExternalHooks: true, headless: true }, () => client.connect())).catch((error: unknown) => error);
    expect(failure).toMatchObject(new MxcImagePathUnverifiedError());
    expect(ask).not.toHaveBeenCalled();
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it.each<{ kind: string; policy?: Omit<TurnExtensionPolicy, "allowExternalHooks"> }>([
    { kind: "headless", policy: { headless: true } },
    { kind: "remote", policy: { remoteControllerAuthority: { kind: "tailnet-controller", actorId: "tailnet:fixture" } } },
    { kind: "unattended owner", policy: { ownerUnattended: true } },
    { kind: "scheduled stage", policy: { unattendedStage: true } },
    { kind: "permission floor", policy: { floor: { code: "other-principal", reason: "Fixture floor" } } },
    { kind: "withheld authority", policy: { withholdSessionAuthority: true } },
    { kind: "no desktop surface" },
    { kind: "no desktop owner in a turn", policy: {} },
    { kind: "required isolation" },
    { kind: "backend ineligible" },
  ])("preserves the ranked stdio MCP refusal for $kind", async ({ kind, policy }) => {
    const limitation = setupProtectedNameLimitation();
    const env = kind === "headless" || kind === "remote" ? { PATH: "C:\\approved-tools" } : undefined;
    runtime.spawnHolder.mockImplementationOnce(async (input: { holderEnv: Record<string, string> }) => {
      if (env) expect(input.holderEnv).toMatchObject(env);
      if (kind === "backend ineligible") runtime.releaseRefused = true;
      throw limitation;
    });
    if (kind === "no desktop surface") {
      configureWindowsExtensionDesktop({ secrets: async () => { throw new Error("Unexpected secret read"); },
        surface: () => undefined, policyEpoch: () => policyEpoch });
    }
    if (kind === "required isolation") vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", "1");
    const id = "ineligible-protected-name";
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(id, command)]));
    const client = new McpClient({ id, transport: "stdio", command, cwd, ...(env ? { env } : {}) }, governance, new ToolRegistry(), unusedNetworkFetch);
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });
    const connect = () => policy === undefined ? client.connect()
      : turnExtensionPolicyContext.run({ allowExternalHooks: true, ...policy }, () => client.connect());
    const failure = await (kind === "no desktop owner in a turn" ? connect()
      : runWithWindowsExtensionDesktopOwner("local", signal.signal, connect)).catch((error: unknown) => error);

    expect(ask).not.toHaveBeenCalled();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(runtime.spawnHolder).toHaveBeenCalledOnce();
    expect(failure).toMatchObject(new MxcWritableDenyAncestorError(limitation.denied, limitation.grant));
  });

  it.each<{ kind: string; policy: TurnExtensionPolicy }>([
    { kind: "no desktop owner", policy: { allowExternalHooks: true } },
    { kind: "headless", policy: { allowExternalHooks: true, headless: true } },
    { kind: "remote", policy: { allowExternalHooks: true,
      remoteControllerAuthority: { kind: "tailnet-controller", actorId: "tailnet:fixture" } } },
  ])("preserves the ranked plugin hook refusal for $kind", async ({ policy }) => {
    const limitation = setupProtectedNameLimitation();
    runtime.spawnHolder.mockRejectedValueOnce(limitation);
    const { manager } = pluginHookFixture();
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });

    await expect(turnExtensionPolicyContext.run(policy, () => manager.runPreToolUse({
      toolName: "fs_write", source: "builtin", category: "write", input: {}, sessionId: "hook session", trustOrigin: "user-keyboard",
    }, { cwd }))).resolves.toMatchObject({
      decision: "deny",
      reason: expect.stringContaining(new MxcWritableDenyAncestorError(limitation.denied, limitation.grant).message),
    });
    expect(runtime.spawnHolder).toHaveBeenCalledOnce();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it("keeps the incumbent when only the configured-deny policy epoch changes during the card", async () => {
    const limitation = setupProtectedNameLimitation();
    const offered = deferred<string>();
    const decision = deferred<ReadonlyMap<string, "yes">>();
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(([request]) => {
      offered.resolve(request!.key);
      return decision.promise;
    });
    setExtensionStartAsker({ ask, notify: () => {} });
    const retire = vi.fn(async () => {});
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { beforeCreate(): Promise<void>; assertCreate(): void }) => {
      await admission.beforeCreate();
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });

    const launch = begin({ ...input(), limitation }, retire);
    const earlySettlement = () => { throw new Error("Launch settled before offering the card"); };
    const key = await Promise.race([offered.promise, launch.then(earlySettlement, earlySettlement)]);
    policyEpoch = "second policy";
    decision.resolve(new Map([[key, "yes"]]));

    const failure = await launch.catch((error: unknown) => error);
    expect(ask).toHaveBeenCalledOnce();
    expect(retire).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(startMxc).not.toHaveBeenCalled();
    expect(failure).toMatchObject({ message: "Trusted Windows extension start was refused" });
  });

  it("refuses saved host trust after a configured write deny overlaps the protected name", async () => {
    const limitation = setupProtectedNameLimitation();
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementation(async ([request]) => new Map([[request!.key, "trust-definition"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });

    await expect(begin({ ...input(), limitation })).rejects.toThrow("Fixture reached create");
    expect(runtime.revisions.size).toBe(1);
    create.mockClear();
    runtime.spawn.mockClear();

    runtime.deniedWritePaths = [limitation.denied];
    await expect(begin({ ...input(), limitation })).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledOnce();
  });

  it.each(["before approval", "during retirement"] as const)("creates no protected-name target after reported backend loss %s", async when => {
    const limitation = setupProtectedNameLimitation();
    const observation = observeWindowsBackend("container", "extension");
    const reportLoss = () => { expect(reportWindowsBackendLoss(observation)).toBe(true); };
    const retireIncumbent = vi.fn(async () => {
      await Promise.resolve();
      if (when === "during retirement") reportLoss();
    });
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementation(async ([request]) => new Map([[request!.key, "yes"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { beforeCreate(): Promise<void>; assertCreate(): void }) => {
      await admission.beforeCreate();
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });
    if (when === "before approval") reportLoss();

    await expect(begin({ ...input(), limitation }, retireIncumbent)).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(when === "before approval" ? 0 : 1);
    expect(retireIncumbent).toHaveBeenCalledTimes(when === "before approval" ? 0 : 1);
  });

  it.each(["platform absence", "protected-name limitation"] as const)(
    "creates no target when backend loss is reported while the desktop card awaits an answer for %s",
    async cause => {
      const limitation = cause === "protected-name limitation" ? setupProtectedNameLimitation() : undefined;
      const observation = observeWindowsBackend("container", "extension");
      const offered = deferred<string>();
      const decision = deferred<ReadonlyMap<string, "yes">>();
      const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(([request]) => {
        offered.resolve(request!.key);
        return decision.promise;
      });
      setExtensionStartAsker({ ask, notify: () => {} });
      const create = vi.fn();
      runtime.spawn.mockImplementation(async (admission: { beforeCreate(): Promise<void>; assertCreate(): void }) => {
        await admission.beforeCreate();
        admission.assertCreate();
        create();
        throw new Error("Fixture reached create");
      });
      const launch = begin({ ...input(), ...(limitation ? { limitation } : {}) });
      const earlySettlement = () => { throw new Error("Launch settled before offering the card"); };
      const key = await Promise.race([offered.promise, launch.then(earlySettlement, earlySettlement)]);
      try {
        expect(reportWindowsBackendLoss(observation)).toBe(true);
      } finally {
        decision.resolve(new Map([[key, "yes"]]));
        await expect(launch).rejects.toThrow();
      }
      expect(ask).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
      expect(runtime.spawn).not.toHaveBeenCalled();
      expect(startMxc).not.toHaveBeenCalled();
    },
  );

  it.each(["supervisor missing before the offer", "supervisor missing at helper readiness", "SDK inventory changed at helper readiness"] as const)(
    "refuses a protected-name host launch with the %s", async (change) => {
    runtime.ready = true;
    runtime.resourcePath = cwd;
    const supervisor = join(cwd, "app.asar", "dist", "src", "main", "mxc-extension-supervisor.js");
    const nodeModules = join(cwd, "app.asar.unpacked", "node_modules");
    mkdirSync(nodeModules, { recursive: true });
    mkdirSync(join(supervisor, ".."), { recursive: true });
    const missingBeforeOffer = change === "supervisor missing before the offer";
    const changesSdk = change === "SDK inventory changed at helper readiness";
    if (!missingBeforeOffer) writeFileSync(supervisor, "fixture supervisor");
    const deny = join(cwd, ".ave", "commands");
    const limitation = new MxcProtectedNameLimitationError(new MxcWritableDenyAncestorError(deny, cwd), [
      { denied: deny, grant: cwd, kind: "required-protected-name", denyRows: [], identities: [] },
    ], getWindowsContainerBackendLossEpoch());
    const inventoryError = new Error("Fixture SDK inventory changed");
    runtime.verifySdk.mockImplementation(modules => {
      if (readdirSync(modules).length) throw inventoryError;
    });
    startMxc.mockImplementationOnce(async retain => {
      runtime.verifySdk(nodeModules);
      retain?.({ invocation: fixtureInvocation(), assertCurrent: assertMxcSupervisorPayloadStatic, release: async () => {} });
      throw limitation;
    });
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      if (changesSdk) writeFileSync(join(nodeModules, "unexpected-sdk-entry"), "fixture");
      else rmSync(supervisor);
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementation(async ([request]) => new Map([[request!.key, "yes"]]));
    setExtensionStartAsker({ ask, notify: () => {} });

    const failure: unknown = await begin({ ...input(), limitation }).catch((error: unknown) => error);
    expect(create).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(missingBeforeOffer ? 0 : 1);
    expect(startMxc).toHaveBeenCalledTimes(missingBeforeOffer ? 0 : 1);
    if (changesSdk) {
      expect(runtime.spawn).toHaveBeenCalledOnce();
      expect(runtime.verifySdk).toHaveBeenCalledTimes(2);
      expect(failure).toBe(inventoryError);
    } else {
      expect(failure).toMatchObject({ name: "MxcCapabilityUnavailableError", message: "Native extension supervisor is unavailable" });
    }
  });

  it.each(["disabled", "permitted"] as const)("honors the extension plan when an installed account backend is %s", async mode => {
    const disabled = mode === "disabled";
    runtime.extensionPlan = planWindowsExtensionHolder({
      requested: !disabled, mxc: { state: "unavailable", reason: "container-unavailable" },
      fallback: { version: "0.0.80", ready: true },
    });
    runtime.account.refresh.mockResolvedValue({ epoch: 1, state: "operational" });
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementation(async ([request]) => new Map([[request!.key, "yes"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });

    expect(runtime.extensionPlan.selectedBackend).toBe(disabled ? "none" : "srt-win");
    expect(windowsExtensionPlatformCandidate()).toBe(false);
    await expect(begin()).rejects.toThrow(disabled ? "Fixture reached create" : "Trusted Windows extension start was refused");
    expect(create).toHaveBeenCalledTimes(disabled ? 1 : 0);
    expect(ask).toHaveBeenCalledTimes(disabled ? 1 : 0);
    expect(runtime.account.refresh).not.toHaveBeenCalled();
    expect(ask.mock.calls[0]?.[0][0]?.trustedWindows?.reason).toBe(disabled ? platformCause.code : undefined);
  });

  it.each<{ kind: string; policy: TurnExtensionPolicy }>([
    { kind: "headless", policy: { allowExternalHooks: true, headless: true } },
    { kind: "remote", policy: { allowExternalHooks: true,
      remoteControllerAuthority: { kind: "tailnet-controller", actorId: "tailnet:fixture" } } },
    { kind: "local desktop", policy: { allowExternalHooks: true } },
  ])("keeps isolation-off stdio MCP on the ordinary route for $kind", async ({ kind, policy }) => {
    runtime.extensionPlan = planWindowsExtensionHolder({
      requested: false, mxc: { state: "unavailable", reason: "container-unavailable" },
      fallback: { version: "0.0.80", ready: true },
    });
    runtime.legacyTarget = command;
    const legacyReached = new Error("Fixture reached plain spawn");
    runtime.legacySpawn.mockReset().mockImplementation(() => { throw legacyReached; });
    const config = { id: "isolation-off", transport: "stdio", command, cwd } as const;
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(config.id, command)]));
    const client = new McpClient(config, governance, new ToolRegistry(), unusedNetworkFetch);
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });
    const connect = () => turnExtensionPolicyContext.run(policy, () => client.connect());

    try {
      const start = kind === "local desktop" ? runWithWindowsExtensionDesktopOwner("local", signal.signal, connect) : connect();
      await expect(start).rejects.toThrow(legacyReached.message);
      expect(runtime.legacySpawn).toHaveBeenCalledOnce();
      expect(runtime.spawn).not.toHaveBeenCalled();
      expect(runtime.spawnHolder).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    } finally {
      runtime.legacyTarget = undefined;
    }
  });

  it.each(["checking", "rejected", "refused record"] as const)("keeps a separate %s refusal ahead of platform absence", async blocker => {
    if (blocker === "refused record") runtime.releaseRefused = true;
    else runtime.readiness = blocker;
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });
    const candidate = windowsExtensionPlatformCandidate();
    await expect(begin()).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
    expect(candidate).toBe(false);
  });

  it("does not offer trusted host approval for platform absence without a release record", async () => {
    runtime.releaseRegistered = false;
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });

    const candidate = windowsExtensionPlatformCandidate();
    await expect(begin()).rejects.toThrow();
    expect({ candidate, offers: ask.mock.calls.length }).toEqual({ candidate: false, offers: 0 });
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it.each([
    { record: "missing", typed: true }, { record: "invalid", typed: true },
    { record: "missing", typed: false }, { record: "invalid", typed: false },
  ])("routes stdio MCP with a $record release record (typed incompatibility $typed)", async ({ record, typed }) => {
    runtime.releaseRegistered = record !== "missing";
    runtime.releaseRefused = record === "invalid";
    runtime.typedPlatformAbsence = typed;
    configureWindowsNoRecordPolicy(true, {});
    const unregister = runtime.releaseRefused ? registerMxcReleaseGateRefusal() : undefined;
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: cwd, sid: "S-1-5-21-1000" });
    runtime.legacyTarget = command;
    runtime.legacySpawn.mockReset().mockImplementation(() => { throw new Error("Fixture reached plain spawn"); });
    const policyPath = join(cwd, "policy.json");
    writeFileSync(policyPath, JSON.stringify(buildPolicy([])));
    const config = { id: "release-record", transport: "stdio", command, cwd } as const;
    const manager = new McpManager(new McpGovernance(policyPath), new ToolRegistry(), unusedNetworkFetch,
      join(cwd, "servers.json"), undefined, undefined, {
        getSecret: async () => userServerFingerprint(config), setSecret: async () => {}, deleteSecret: async () => {},
      });
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(
      async starts => new Map(starts.map(start => [start.key, "yes"])),
    );
    setExtensionStartAsker({ ask, notify: () => {} });

    try {
      await manager.connectServer(config).catch(() => {});
      await settlePendingExtensionStarts({ sessionId: "local", attended: true });
      expect({
        genericPrompts: ask.mock.calls.length, plainStarts: runtime.legacySpawn.mock.calls.length,
        trustedStarts: runtime.spawn.mock.calls.length,
      }).toEqual({ genericPrompts: 1, plainStarts: 1, trustedStarts: 0 });
      expect(ask.mock.calls[0]?.[0][0]?.trustedWindows).toBeUndefined();
    } finally {
      runtime.legacyTarget = undefined;
      runtime.typedPlatformAbsence = true;
      __resetExtensionStartsForTest();
      _resetAveHomePrivacyForTest();
      unregister?.();
    }
  });

  it("creates no target when the platform release record is withdrawn at helper readiness", async () => {
    const createTarget = vi.fn();
    answer("yes");
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      runtime.releaseRegistered = false;
      admission.assertCreate();
      createTarget();
      throw new Error("Fixture received create instruction");
    });

    const launch = begin();
    await expect(launch).rejects.toThrow();
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(createTarget).not.toHaveBeenCalled();
  });

  it("refuses a release record that changes while the desktop card is open", async () => {
    answer("yes", () => { runtime.releaseRefused = true; });
    await expect(begin()).rejects.toThrow();
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("reviews a packaged bootstrap and refuses a change to its member bytes", async () => {
    const archive = join(cwd, "app.asar");
    const entry = join(archive, "dist", "plugin-child-main.js");
    writeFileSync(archive, "archive");
    const bootstrap = { path: entry, contents: "reviewed bootstrap" };
    runtime.bootstrap = bootstrap;
    const mutate = vi.fn(() => { bootstrap.contents = "changed bootstrap"; });
    answer("yes", mutate);
    const start = { ...input(), kind: "plugin-child" as const, args: [entry], scripts: [entry], bootstrapArchive: archive };
    await expect(begin(start)).rejects.toThrow();
    expect(mutate).toHaveBeenCalledOnce();
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("shows reviewed arguments while masking credential options", async () => {
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });
    await expect(begin({ ...input(), args: [
      "serve", "--mode=read", "--api-key", "fixture-secret", "--password=another-secret",
      "--passwd", "multiple words", "--private-key", "--value-like-a-flag", "--port", "8000",
      "/password", "--entire fixture value", "/token:fixture-token", "/verbose",
    ] })).rejects.toThrow();
    expect(ask).toHaveBeenCalledWith([expect.objectContaining({
      trustedWindows: expect.objectContaining({ argv: [
        "serve", "--mode=read", "--api-key", "[redacted]", "--password=[redacted]",
        "--passwd", "[redacted]", "--private-key", "[redacted]", "--port", "8000",
        "/password", "[redacted]", "/token=[redacted]", "/verbose",
      ] }),
    })], expect.anything());
  });

  it("keeps the split value of a dotted Windows credential option out of the serialized card", async () => {
    const value = "opaqueFixtureValue42";
    const requestAndWait = vi.fn(async (request: ApprovalRequestInput) => ({ requestId: request.id, choice: "deny-once" as const }));
    setExtensionStartAsker(createExtensionStartAsker({
      approvalGate: { requestAndWait },
      reason: () => "Windows extension start",
      notify: () => {},
    }));

    await expect(begin({ ...input(), args: ["/client.secret", value] })).rejects.toThrow();
    expect(requestAndWait).toHaveBeenCalledOnce();
    const serialized = JSON.stringify(requestAndWait.mock.calls[0]?.[0].args);
    expect(serialized).not.toContain(value);
    expect(serialized).toContain(JSON.stringify(["/client.secret", "[redacted]"]));
  });

  it("passes distinct full redacted arguments to the desktop card", async () => {
    const prefix = "a".repeat(510);
    const secret = "opaqueFixtureValue42";
    const argv = ["first", "second"].map(tail => JSON.stringify({ payload: prefix + tail, password: secret }));
    const requestAndWait = vi.fn(async (request: ApprovalRequestInput) => ({ requestId: request.id, choice: "deny-once" as const }));
    setExtensionStartAsker(createExtensionStartAsker({
      approvalGate: { requestAndWait },
      reason: () => "Windows extension start",
      notify: () => {},
    }));

    await expect(begin({ ...input(), args: argv })).rejects.toThrow();
    expect(requestAndWait).toHaveBeenCalledOnce();
    const serialized = JSON.stringify(requestAndWait.mock.calls[0]?.[0].args);
    expect(serialized).not.toContain(secret);
    expect(serialized).toContain(prefix + "first");
    expect(serialized).toContain(prefix + "second");
  });


});
