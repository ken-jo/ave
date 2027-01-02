import { COMMAND_LINE } from "../../__tests__/support/turn-start.js";
import { wirePackageGenerations } from "../../__tests__/support/package-generations.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { execFileSync, type ChildProcess } from "node:child_process";
import * as permissionLog from "../../lib/permission-log.js";
import { readAveHomeTreeDigestSync } from "../../shared/ave-home-trust.js";
import { PluginHookTrustStore } from "../../hooks/plugin-hook-projection.js";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { runOneHookScript } from "../../hooks/script-hook-runner.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { initializeAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { createConversationActivityCoordinator } from "../../engine/conversation-activity-coordinator.js";
import { LocalExecution, type LocalExecutionCandidate } from "../../marketplace/content/local-execution.js";
import { LocalContent } from "../../marketplace/content/local-content.js";
import { LocalExtensionExecution } from "../../marketplace/content/local-extension-execution.js";
import { policySource } from "../../marketplace/__tests__/fixtures/policy.js";
import { AgentProfileStore } from "../../main/agent-profile-store.js";
import { PersonaPromptStore } from "../../main/persona-prompt-store.js";
import { SkillStore } from "../../main/skill-store.js";
import * as managedChildProcesses from "../../main/managed-child-processes.js";
import { admittedMxcChild, nativePluginLaunch } from "../../__tests__/support/mxc-plugin-launch.js";
import { consumePluginChildInput } from "../../__tests__/support/plugin-child-input.js";
import { servePluginChild } from "../../plugins/isolation/plugin-child-main.js";
import { SYNTHETIC_MXC_STAGING_PARENT } from "../../__tests__/support/mxc-staging-parent.js";
import { createOutOfProcessPluginFactory } from "../../plugins/isolation/out-of-process-plugin.js";
import { PluginChildTerminationUnverifiedError } from "../../plugins/isolation/plugin-child-transport.js";
import { createNoopHostApiForTests } from "../../plugins/runtime.js";
import { PluginArtifactStore } from "../../plugins/plugin-artifact-store.js";
import type { PluginRuntimeGenerationProjection } from "../../plugins/plugin-host-generation.js";
import { PluginContributionTrustStore, type LocalExtensionStartBinding } from "../../plugins/plugin-contribution-trust.js";
import type { RuntimePlugin } from "../../plugins/types.js";
import { AGENT_PLUGINS_SCHEMA_URL, AVE_EXTENSION_NAMESPACE } from "../../plugins/public-contract.js";
import type { ConfinedChildSpec, MxcConfinedChildSpec } from "../confined-child.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "../../mcp/__tests__/test-helpers.js";
import { McpClient } from "../../mcp/mcp-client.js";
import { expandPluginStdioValue } from "../../mcp/portable-stdio.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { PluginMcpTrustStore, prepareBundledMcpProjection } from "../../mcp/plugin-mcp-projection.js";
import { userServerFingerprint } from "../../mcp/user-server-trust.js";
import { ToolRegistry } from "../../tools/registry.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import * as aveHomeAuthority from "../../shared/ave-home-authority.js";
import { turnExtensionPolicyContext, type TurnExtensionPolicy } from "../../shared/turn-extension-policy.js";
import { resolveHostProgram } from "../../shared/host-program-path.js";
import * as windowsHomeEffect from "../../shared/windows-home-effect.js";
import * as launchAccount from "../windows-launch-account.js";
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { localExtensionPrincipal } from "../../shared/local-extension-principal.js";
import type { ApprovalRequestInput } from "../approval-gate.js";
import { createExtensionStartAsker } from "../extension-start-asker.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindExtensionFileDenies, savedFileDenies } from "../rules/scoped-rule-matcher.js";

vi.mock("../windows-extension-start-integrity.js", async original => ({
  ...await original<typeof import("../windows-extension-start-integrity.js")>(),
  assertWindowsExtensionStartIntegrity: () => {},
  commitWindowsExtensionStart: (spend: () => unknown) => spend(),
}));
import { __resetExtensionStartsForTest, listPendingExtensionStarts, setExtensionStartAsker, settlePendingExtensionStarts } from "../extension-start-consent.js";
import { probeExtensionStart } from "../os-sandbox.js";
import { MxcExtensionReadinessRefusedError, MxcExternalImageLimitationError, MxcImagePathUnverifiedError, MxcProcessCleanupError, MxcProcessContractError, MxcProtectedNameLimitationError, MxcWritableDenyAncestorError } from "../mxc-extension-errors.js";
import * as mxcExtensionProcess from "../mxc-extension-process.js";
import { isMcpServerWrapped, setPluginWorkerConfinementRequestedAtBoot } from "../sandbox-capability.js";
import { planWindowsExtensionHolder } from "../mxc-extension-readiness.js";
import { WINDOWS_BACKEND_EVIDENCE, type WindowsBackendEvidence } from "../windows-confinement-evidence.js";
import { openWindowsExtensionAttempt, windowsExtensionKey } from "../windows-extension-lifecycle.js";
import type { MxcBundledHolderInput } from "../../sandbox/wrap-bundled-command.js";
import { startWindowsExtensionJob } from "../windows-extension-job.js";
import { configureWindowsExtensionDesktop, revokeWindowsExtensionTrust, runWithWindowsExtensionDesktopOwner, startWindowsExtension, type WindowsExtensionDefinition, windowsExtensionPlatformCandidate } from "../windows-extension-launch.js";

function approvalKey(request: { readonly key: string } | undefined): string {
  if (!request) throw new Error("Expected a launch approval request");
  return request.key;
}

const runtime = vi.hoisted(() => {
  const account = { isCurrent: () => true, refresh: vi.fn<() => Promise<WindowsBackendEvidence>>() };
  const container = { isCurrent: () => true, refresh: async (): Promise<WindowsBackendEvidence> => ({
    epoch: 1, state: "absent", platformIncompatibility: "mxc-base-container-unavailable",
  }) };
  const probeContainer = vi.fn();
  return {
    account, container, probeContainer, probeAccount: vi.fn(), realEvidence: false, realDacls: false, helperIdentity: "fixture helper",
    launchAccount: undefined as { cwd: string; elevated: boolean } | undefined,
    unavailablePlan: { selectedBackend: "none", readiness: "unavailable" },
    offPlan: { selectedBackend: "none", readiness: "off" },
    checkingPlan: { selectedBackend: "none", readiness: "checking" },
    rejectedPlan: { selectedBackend: "none", readiness: "rejected" },
    unavailableMxc: { mxc: { state: "unavailable", reason: "container-unavailable", containerBackendAbsent: true },
      accountBackendAbsent: true },
    availableMxc: { mxc: { state: "available" } },
    ready: false, spawn: vi.fn(), spawnHolder: vi.fn(), spawnPluginChild: vi.fn(),
    mxcPlan: { selectedBackend: "mxc", readiness: "ready" },
    extensionPlan: undefined as ReturnType<typeof planWindowsExtensionHolder> | undefined,
    readiness: "unavailable" as "unavailable" | "off" | "checking" | "rejected",
    typedPlatformAbsence: true,
    legacyTarget: undefined as string | undefined, legacySpawn: vi.fn(),
    bootstrap: undefined as { path: string; contents: string } | undefined,
    projectIdentity: undefined as { root: string; fileId: string } | undefined,
    imageAlias: undefined as { path: string; target: string } | undefined,
    resourcePath: undefined as string | undefined,
    revisions: new Map<string, string>(), deniedPaths: [] as string[], deniedWritePaths: [] as string[],
    verifySdk: vi.fn<(nodeModules: string) => void>(), verifySupervisor: vi.fn(),
    manualBeforeCreate: false, accountSelected: false, accountSpawn: vi.fn(), accountGrant: vi.fn(),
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
      if (args[0] === runtime.legacyTarget) return runtime.legacySpawn();
      return actual.spawn(...args);
    },
  };
});
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      const [path] = args;
      if (runtime.resourcePath !== undefined && path === join(runtime.resourcePath, "app.asar", "dist", "src", "main", "mxc-extension-supervisor.js")) {
        return { isFile: () => true };
      }
      return fs.statSync(...args);
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => runtime.bootstrap?.path === args[0]
      ? Buffer.from(runtime.bootstrap.contents) : fs.readFileSync(...args),
  };
});

vi.mock("../../shared/windows-path-facts.js", async (original) => {
  const actual = await original<typeof import("../../shared/windows-path-facts.js")>();
  return {
    ...actual,
    readWindowsBootDacls: async (...args: Parameters<typeof actual.readWindowsBootDacls>) => {
      const [paths, options] = args;
      if (paths.length !== 1 || !options?.signal) return actual.readWindowsBootDacls(...args);
      if (!runtime.realDacls) return [{ exists: true, currentUserSid: "S-1-5-21-1000", elevated: false }];
      const rows = await actual.readWindowsBootDacls(...args);
      const account = runtime.launchAccount;
      return account && paths[0] && actual.windowsPathKey(paths[0]) === actual.windowsPathKey(account.cwd)
        ? rows.map(row => ({ ...row, elevated: account.elevated })) : rows;
    },
    readWindowsDacls: (...args: Parameters<typeof actual.readWindowsDacls>) => {
      if (!runtime.realDacls) return [{ exists: true, currentUserSid: "S-1-5-21-1000", elevated: false }];
      return actual.readWindowsDacls(...args);
    },
  };
});
vi.mock("../windows-launch-account.js", async original => {
  const actual = await original<typeof import("../windows-launch-account.js")>();
  return {
    readWindowsLaunchAccount: (cwd: Parameters<typeof actual.readWindowsLaunchAccount>[0]) => {
      if (!runtime.realDacls) return { currentUserSid: "S-1-5-21-1000", elevated: false };
      const account = actual.readWindowsLaunchAccount(cwd);
      // Vary the desktop token independently of the runner, retaining native cwd checks.
      const simulated = runtime.launchAccount;
      return account && simulated && windowsPathFacts.windowsPathKey(cwd.path) === windowsPathFacts.windowsPathKey(simulated.cwd)
        ? { ...account, elevated: simulated.elevated } : account;
    },
  };
});
vi.mock("../../main/windows-job-launcher.js", async original => ({
  ...await original<typeof import("../../main/windows-job-launcher.js")>(),
  resolveWindowsJobLauncher: () => process.execPath,
}));
vi.mock("../../main/host-resources.js", async original => {
  const actual = await original<typeof import("../../main/host-resources.js")>();
  return {
    ...actual,
    getHostResources: () => runtime.resourcePath === undefined ? actual.getHostResources()
      : { resourcePath: runtime.resourcePath, isPackaged: true },
    getConfiguredHostResources: () => runtime.resourcePath === undefined ? actual.getConfiguredHostResources()
      : { resourcePath: runtime.resourcePath, isPackaged: true },
  };
});
vi.mock("../sandbox-capability.js", async (original) => ({
  ...await original<typeof import("../sandbox-capability.js")>(),
  getExtensionBackendPlan: () => runtime.ready ? runtime.mxcPlan
    : runtime.extensionPlan ?? (runtime.realEvidence ? runtime.unavailablePlan : {
      unavailable: runtime.unavailablePlan, off: runtime.offPlan, checking: runtime.checkingPlan, rejected: runtime.rejectedPlan,
    }[runtime.readiness]),
  getWindowsSandboxSubstrate: () => runtime.ready ? runtime.availableMxc : runtime.realEvidence ? runtime.unavailableMxc : ({ mxc: {
    state: "unavailable", reason: "container-unavailable",
    ...(runtime.typedPlatformAbsence ? { containerBackendAbsent: true } : {}),
  } }),
}));
vi.mock("../os-sandbox.js", async (original) => ({
  ...await original<typeof import("../os-sandbox.js")>(),
  checkSandboxDependencies: () => runtime.probeAccount(),
  getUserReadDenies: () => runtime.deniedPaths,
  getUserWriteDenies: () => runtime.deniedWritePaths,
}));
vi.mock("../mxc-windows.js", async original => ({
  ...await original<typeof import("../mxc-windows.js")>(),
  detectHostMxcPrerequisites: () => runtime.probeContainer(),
  getHostWxcExecIdentity: () => runtime.helperIdentity,
}));
vi.mock("../windows-confinement-evidence.js", async original => {
  const actual = await original<typeof import("../windows-confinement-evidence.js")>();
  return { ...actual, get WINDOWS_BACKEND_EVIDENCE() {
    return runtime.realEvidence ? actual.WINDOWS_BACKEND_EVIDENCE : { account: runtime.account, container: runtime.container };
  } };
});
vi.mock("../admitted-obligation.js", async original => {
  const actual = await original<typeof import("../admitted-obligation.js")>();
  return {
    ...actual,
    admitWindowsLookupPaths: (paths: string[]) => new Map(paths.filter(path => path !== runtime.bootstrap?.path).map(path => {
      const account = runtime.launchAccount;
      if (runtime.realDacls && account && windowsPathFacts.windowsPathKey(path) === windowsPathFacts.windowsPathKey(account.cwd)) {
        const observed = actual.admitWindowsLookupPaths([path], "mxc-launch", "fresh").get(path);
        if (!observed?.identity) throw new Error("Missing native cwd identity");
        return [path, { target: observed.target, kind: observed.kind, identity: observed.identity }];
      }
      return [path, {
        target: runtime.imageAlias?.path === path ? runtime.imageAlias.target : path,
        kind: /\.[cm]?[jt]s$/iu.test(path) && !existsSync(path) ? "missing" : /\.(exe|asar|[cm]?[jt]s)$/iu.test(path) ? "file" : "dir",
        identity: { volumeSerial: "fixture", fileId: runtime.projectIdentity?.root === path ? runtime.projectIdentity.fileId : path },
      }];
    })),
  };
});
type MockMxcSpec = Pick<MxcBundledHolderInput, "windowsAttempt" | "command" | "args" | "baseEnv" | "cwd" | "assertStillValid" | "assertDefinitionCurrent">;
type MockExit = "verified" | "unconfirmed" | "not-created";

async function mockMxcStart<T extends { release(): Promise<void> }, S extends MockMxcSpec>(start: (value: S) => Promise<T>, spec: S): Promise<T> {
  const attempt = spec.windowsAttempt;
  if (!attempt) return start(spec);
  const exited = deferred<MockExit>();
  let crossed = false;
  const cross = () => {
    if (crossed) return;
    attempt.commitCreate({ route: "mxc", create: () => {}, bindExit: () => exited.promise });
    crossed = true;
  };
  try {
    const value = await start({ ...spec, assertStillValid: (phase?: "create") => {
      spec.assertStillValid?.(phase);
      if (phase === "create") {
        if (spec.assertDefinitionCurrent) {
          if (!spec.cwd) throw new Error("Expected prepared cwd");
          spec.assertDefinitionCurrent({
            command: spec.command, args: spec.args, cwd: spec.cwd,
            environment: Object.fromEntries(Object.entries(spec.baseEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)),
          });
        }
        cross();
      }
    } });
    cross();
    return { ...value, release: async () => {
      try { await value.release(); exited.resolve("verified"); }
      catch (error) { exited.resolve("unconfirmed"); throw error; }
    } };
  } catch (error) {
    if (crossed) exited.resolve(error instanceof MxcProcessCleanupError ? "unconfirmed" : "not-created");
    throw error;
  }
}

async function mockHostStart(input: Parameters<typeof startWindowsExtensionJob>[0]) {
  const attempt = input.attempt;
  const exited = deferred<MockExit>();
  const commit = () => attempt.commitCreate({
    route: "host", create: () => {}, authorize: input.assertCreate, bindExit: () => exited.promise,
  });
  const authorizeCreate = () => input.remember ? input.remember(() => {}, commit) : commit();
  try {
    let beforeCreate: Promise<void> | undefined;
    const prepare = () => beforeCreate ??= Promise.resolve(input.beforeCreate?.());
    if (!runtime.manualBeforeCreate) await prepare();
    const started = await runtime.spawn({ ...input, beforeCreate: prepare, assertCreate: authorizeCreate }) as Awaited<ReturnType<typeof startWindowsExtensionJob>>;
    void started?.exit?.then(outcome => exited.resolve(outcome.kind === "verified" ? "verified" : "unconfirmed"));
    return started;
  } catch (error) {
    exited.resolve(error instanceof MxcProcessCleanupError ? "unconfirmed" : "not-created");
    throw error;
  }
}

vi.mock("../../sandbox/wrap-bundled-command.js", async original => ({
  ...await original<typeof import("../../sandbox/wrap-bundled-command.js")>(),
  isMxcExtensionBackendSelected: () => runtime.ready,
  spawnMxcBundledHolder: (spec: MxcBundledHolderInput) => mockMxcStart(spec => runtime.spawnHolder(spec), spec),
}));
vi.mock("../confined-child.js", async original => ({
  ...await original<typeof import("../confined-child.js")>(),
  spawnConfinedChild: (spec: ConfinedChildSpec) => runtime.accountSpawn(spec),
  spawnMxcConfinedChild: (spec: MxcConfinedChildSpec) => mockMxcStart(spec => runtime.spawnPluginChild(spec), spec),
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
  startWindowsExtensionJob: vi.fn(async (input: Parameters<typeof startWindowsExtensionJob>[0]) => {
    if (input.route !== "legacy") return mockHostStart(input);
    input.assertCreate();
    return runtime.legacySpawn();
  }),
}));
vi.mock("../windows-extension-trust.js", async (original) => {
  const actual = await original<typeof import("../windows-extension-trust.js")>();
  return {
    ...actual,
    WindowsExtensionTrust: class extends actual.WindowsExtensionTrust {
      constructor() {
        super({
          read: () => ({ version: 1, receipts: Object.fromEntries(runtime.revisions) }),
          write: ({ receipts }, current, committed) => {
            if (!current()) throw new Error("stale");
            runtime.revisions = new Map(Object.entries(receipts));
            committed();
          },
        });
      }
    },
    windowsExtensionFingerprintKey: () => Buffer.alloc(32, 7),
    prepareWindowsExtensionTrustStorage: async () => {},
  };
});

withSourceHostResources();

describe.runIf(process.platform === "win32")("ordinary Windows target admission", () => {
  let cwd: string;
  let command: string;
  let signal: AbortController;
  const owner = { surfaceId: "desk", generation: 1 };
  let desktopSurface: typeof owner | undefined;
  const startMxc = vi.fn(async () => "confined");
  const input = () => ({
    kind: "mcp-stdio" as const, componentId: cwd, source: "fixture", generation: "fixture",
    command, args: [], cwd, environment: {}, isolation: "optional" as const,
    assertCurrent: () => {}, signal: signal.signal,
  });
  type TestLaunch = WindowsExtensionDefinition & Omit<NonNullable<Parameters<typeof startWindowsExtension>[0]>, "attempt">
    & { limitation?: MxcProtectedNameLimitationError };
  const begin = async (start: TestLaunch = input(), retire?: () => Promise<void>) => {
    const key = windowsExtensionKey(start.kind, null, start.componentId);
    if (retire) {
      const exit = deferred<"verified">();
      const incumbent = openWindowsExtensionAttempt(key, { retire: async () => { await retire(); exit.resolve("verified"); } });
      incumbent.commitCreate({ route: "mxc", create: () => {}, bindExit: () => exit.promise });
    }
    const attempt = openWindowsExtensionAttempt(key);
    return runWithWindowsExtensionDesktopOwner("local", signal.signal, async () => {
      try {
        return await startWindowsExtension({ ...start, attempt }, {
          mxcSelected: () => start.limitation !== undefined,
          ordinary: async () => { throw new MxcProcessContractError("Trusted Windows extension start was refused"); },
          managed: launch => launch({ readDefinition: () => start, mxc: startMxc }),
        });
      } finally {
        attempt.abandon();
      }
    });
  };
  beforeEach(() => {
    runtime.deniedPaths = [];
    runtime.deniedWritePaths = [];
    cwd = mkdtempSync(join(tmpdir(), "win-ext-"));
    command = join(cwd, "target.exe");
    writeFileSync(command, "first image");
    desktopSurface = owner;
    configureWindowsExtensionDesktop({ secrets: async () => ({ read: () => null, write: async () => {} }),
      surface: () => desktopSurface });
    signal = new AbortController();
    runtime.ready = false;
    runtime.typedPlatformAbsence = true;
    runtime.manualBeforeCreate = false;
    runtime.accountSelected = false;
    runtime.accountSpawn.mockReset();
    runtime.accountGrant.mockReset();
    runtime.realEvidence = false;
    runtime.helperIdentity = "fixture helper";
    runtime.extensionPlan = undefined;
    runtime.account.refresh.mockReset().mockResolvedValue({ epoch: 1, state: "absent" });
    runtime.probeAccount.mockReset().mockResolvedValue({ accountBackendAbsent: true, errors: [], warnings: [] });
    runtime.probeContainer.mockReset().mockResolvedValue({
      ...runtime.unavailableMxc.mxc, baseContainerApiPresent: false, platformIncompatibility: "mxc-base-container-unavailable",
    });
    runtime.readiness = "unavailable";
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
  afterEach(async () => {
    bindExtensionFileDenies(async () => []);
    runtime.realDacls = false;
    runtime.launchAccount = undefined;
    setPluginWorkerConfinementRequestedAtBoot(false);
    setExtensionStartAsker(undefined);
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  const answer = (response: "yes" | "no" | "trust-definition", beforeAnswer = () => {}) => {
    setExtensionStartAsker({ ask: async (starts) => {
      beforeAnswer();
      return new Map(starts.map(start => [start.key, response]));
    }, notify: () => {} });
  };

  it("does not publish an approval card after cancellation during the async account check", async () => {
    const asked = vi.fn();
    answer("yes", asked);
    const original = windowsPathFacts.readWindowsBootDacls;
    const account = vi.spyOn(windowsPathFacts, "readWindowsBootDacls").mockImplementationOnce(async (...args) => {
      const rows = await original(...args);
      signal.abort(new Error("account check cancelled"));
      return rows;
    });
    try {
      await expect(begin()).rejects.toThrow(/account check cancelled/u);
      expect(account).toHaveBeenCalledOnce();
      expect(asked).not.toHaveBeenCalled();
      expect(runtime.spawn).not.toHaveBeenCalled();
    } finally {
      account.mockRestore();
    }
  });

  it("reads the same live Windows token as review and rejects a replaced cwd without leaking handles", async () => {
    runtime.realDacls = true;
    const target = join(cwd, "current");
    mkdirSync(target);
    const path = realpathSync.native(target);
    const [observed] = await windowsPathFacts.readWindowsBootDacls([path], { signal: signal.signal });
    if (!observed?.fileId || !observed.volumeSerial) throw new Error("Missing Windows identity");
    const identity = { path, fileId: observed.fileId, volumeSerial: observed.volumeSerial };
    const sync = vi.spyOn(windowsPathFacts, "readWindowsDacls");
    try {
      expect(launchAccount.readWindowsLaunchAccount(identity)).toEqual({
        currentUserSid: observed.currentUserSid, elevated: observed.elevated,
      });
      renameSync(path, `${path}-old`);
      mkdirSync(path);
      expect(launchAccount.readWindowsLaunchAccount(identity)).toBeUndefined();
      renameSync(path, `${path}-new`);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      sync.mockRestore();
    }
  });

  it.each([
    { currentUserSid: "S-1-5-21-2000", elevated: false },
    { currentUserSid: "S-1-5-21-1000", elevated: true },
    undefined,
  ])("checks the live owner again at creation and refuses changed or unverified accounts (%j)", async account => {
    const review = vi.spyOn(windowsPathFacts, "readWindowsBootDacls");
    const sync = vi.spyOn(windowsPathFacts, "readWindowsDacls");
    const live = vi.spyOn(launchAccount, "readWindowsLaunchAccount").mockReturnValue(account);
    const create = vi.fn();
    answer("yes", () => {
      expect(review).toHaveBeenCalledOnce();
      expect(live).not.toHaveBeenCalled();
    });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      admission.assertCreate();
      create();
      throw new Error("unexpected creation");
    });
    try {
      await expect(begin()).rejects.toThrow();
      expect(live).toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally {
      live.mockRestore();
      sync.mockRestore();
      review.mockRestore();
    }
  });

  it("audits a preflight package seal refusal", async () => {
    const audit = vi.spyOn(permissionLog, "logPermissionEvent");
    try {
      await expect(begin({ ...input(), assertPackageCurrent: () => { throw new Error("Local package seal changed"); } }))
        .rejects.toThrow("Local package seal changed");
      expect(audit).toHaveBeenCalledWith("windows_extension_launch", expect.objectContaining({ disposition: "refused" }));
      expect(runtime.spawn).not.toHaveBeenCalled();
    } finally {
      audit.mockRestore();
    }
  });

  it.each(["deny", "cancelled", "required isolation"] as const)("creates no target for %s", async reason => {
    answer(reason === "deny" ? "no" : "yes", () => {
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
      runtime.manualBeforeCreate = true;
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

  it.each(["yes", "trust-definition"] as const)("spends no host authority when MXC becomes ready during approval (%s)", async response => {
    answer(response, () => { runtime.ready = true; });
    await expect(begin()).resolves.toEqual({ route: "mxc", process: "confined" });
    expect(startMxc).toHaveBeenCalledOnce();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(runtime.revisions.size).toBe(0);
  });

  it("asks again when only the physical project identity changes", async () => {
    const root = join(cwd, "project");
    mkdirSync(root);
    runtime.projectIdentity = { root, fileId: "first-project" };
    const start = { ...input(), project: { id: "project", root } };
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementationOnce(async ([request]) => new Map([[approvalKey(request), "trust-definition"]]))
      .mockImplementationOnce(async ([request]) => new Map([[approvalKey(request), "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      await admission.assertCreate();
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
      .mockImplementationOnce(async ([request]) => new Map([[approvalKey(request), "trust-definition"]]))
      .mockImplementationOnce(async ([request]) => new Map([[approvalKey(request), "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      await admission.assertCreate();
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
      .mockImplementationOnce(async ([request]) => new Map([[approvalKey(request), "trust-definition"]]))
      .mockImplementationOnce(async ([request]) => new Map([[approvalKey(request), "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      await admission.assertCreate();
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

  it("asks again when the expanded MCP definition changes before host creation", async () => {
    const firstData = join(cwd, "first data");
    const nextData = join(cwd, "next data");
    mkdirSync(firstData);
    mkdirSync(nextData);
    const launchValues = (data: string) => ({
      args: [expandPluginStdioValue(`--data=\${PLUGIN_DATA}`, cwd, data), "", `\${UNKNOWN}`],
      env: { PLUGIN_ROOT: cwd, PLUGIN_DATA: data },
      pluginDataDir: data,
    });
    const config = {
      id: "expanded-definition", transport: "stdio" as const, command, cwd, bundledPayloadRoot: cwd,
      ...launchValues(firstData),
    };
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(config.id, command)]));
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementationOnce(async ([request]) => new Map([[approvalKey(request), "yes"]]))
      .mockImplementationOnce(async ([request]) => new Map([[approvalKey(request), "no"]]));
    const create = vi.fn();
    setExtensionStartAsker({ ask, notify: () => {} });
    runtime.spawn.mockImplementationOnce(async (admission: { args: readonly string[]; environment: Record<string, string>; assertCreate(): void }) => {
      expect(admission.args).toEqual(launchValues(firstData).args);
      expect(admission.environment).toMatchObject(launchValues(firstData).env);
      Object.assign(config, launchValues(nextData));
      admission.assertCreate();
      create();
      throw new Error("Unexpected target creation");
    });
    const client = new McpClient(config, governance, new ToolRegistry(), unusedNetworkFetch);
    await expect(runWithWindowsExtensionDesktopOwner("local", signal.signal, () => client.connect())).rejects.toThrow();
    expect(ask.mock.calls.map(([requests]) => requests[0]?.trustedWindows?.argv))
      .toEqual([launchValues(firstData).args, launchValues(nextData).args]);
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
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
        workerStatus: { state: "unknown" },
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

  it.each(["launch", "tamper", "live-tree edit"] as const)("dispatches a retained linked entry with its package seal for %s", async outcome => {
    const home = join(cwd, "p");
    vi.stubEnv("AVE_HOME", home);
    runtime.realDacls = true;
    await initializeAveHomeFixture(home);
    const pluginId = "linked-entry";
    const sourceBinding = "a".repeat(64);
    const cacheRoot = join(home, "c");
    const store = new PluginArtifactStore({ installRoot: join(home, "i"), cacheRoot });
    const shim = "node_modules/.bin/resource.txt";
    const sourceRoot = join(cwd, "source");
    const sourceEntry = join(sourceRoot, "entry.cjs");
    mkdirSync(sourceRoot);
    writeFileSync(sourceEntry, [
      `if (require.main === module) process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(shim)}, "utf8"));`,
      "module.exports = async () => ({ handlers: {} });",
    ].join("\n"));
    const sealDirectory = vi.fn<(destination: string, path: string, mode: number) => void>();
    const heldRoot = vi.spyOn(windowsHomeEffect, "acquireWindowsHomeRoot");
    const readDacls = vi.spyOn(windowsPathFacts, "readWindowsDacls");
    const bindAveHomeFiles = aveHomeAuthority.bindAveHomeFiles;
    const protection = vi.spyOn(aveHomeAuthority, "bindAveHomeFiles").mockImplementation((destination, root) => {
      const files = bindAveHomeFiles(destination, root);
      return { ...files, chmod(path, mode) {
        if (basename(destination) === "payload") sealDirectory(destination, path, mode);
        return files.chmod(path, mode);
      } };
    });
    const capture = await store.retainLocalCapture(pluginId, { sourceBinding, files: [
      { path: "plugin.json", data: Buffer.from(JSON.stringify({
        $schema: AGENT_PLUGINS_SCHEMA_URL, name: pluginId, version: "1.0.0", description: "Fixture",
        extensions: { [AVE_EXTENSION_NAMESPACE]: { displayName: "Fixture", entry: "entry.cjs", tools: [] } },
      })) },
      { path: "entry.cjs", data: readFileSync(sourceEntry) },
      { path: shim, data: Buffer.from("staged resource") },
    ] }).finally(() => protection.mockRestore());
    const homeDaclReads = readDacls.mock.calls.map(([paths, options], index) =>
      paths[0] === home && options?.access ? readDacls.mock.results[index]?.value : undefined);
    const heldHome = heldRoot.mock.calls.some(([path], index) =>
      path === home && heldRoot.mock.results[index]?.type === "return" && heldRoot.mock.results[index]?.value !== undefined);
    heldRoot.mockRestore();
    readDacls.mockRestore();
    const trust = new PluginContributionTrustStore("extensionEntry");
    const owner = {
      pluginId: sourceBinding, pluginVersion: capture.receipt.version, generationId: capture.generationId,
      localId: "entry", fingerprint: capture.receipt.artifactSha256,
      localExecution: { sourceId: "linked-source", receiptScope: { child: "", physicalPath: sourceRoot } },
    };
    trust.approveLocal(owner, capture.receipt.artifactSha256);
    const localCapture = trust.bindLocalExtensionStart(owner, capture, signal.signal, () => {});
    runtime.launchAccount = { cwd: capture.pluginRoot, elevated: false };
    const entry = join(capture.pluginRoot, "entry.cjs");
    const bootstrap = join(cwd, "child.js");
    writeFileSync(bootstrap, "fixture bootstrap");
    const pluginDataDir = join(cwd, "data");
    mkdirSync(join(cwd, "storage"));
    const manifest = { id: pluginId, name: pluginId, version: capture.receipt.version, entry, description: "Fixture",
      requires: { hostProtocol: "5" }, tools: [] };
    const registration = { assertCurrent: vi.fn(), dispose: vi.fn(), quarantine: vi.fn(), terminating: vi.fn() };
    const factory = createOutOfProcessPluginFactory({ manifest, localCapture, principal: localExtensionPrincipal(sourceBinding),
      registerSandboxEnvelope: () => registration,
      launch: { kind: "entry", entryPath: entry }, childEntryPath: bootstrap });
    const create = vi.fn((workingDirectory: string) =>
      execFileSync(process.execPath, [entry], { cwd: workingDirectory, encoding: "utf8" }));
    const ask = vi.fn(() => "yes");
    answer("yes", ask);
    const holder = hostJobFixture(() => service.hostGone());
    const service = servePluginChild(consumePluginChildInput(holder.job.stdin, holder.job.stdout), holder.job.stdout);
    void holder.stopping.promise.then(holder.verifyExit);
    runtime.spawn.mockImplementation((admission: Parameters<typeof startWindowsExtensionJob>[0]) => {
      if (outcome === "live-tree edit") writeFileSync(sourceEntry, 'throw new Error("Live entry was loaded");');
      admission.assertCreate();
      create(admission.cwd);
      return holder.job;
    });
    const launch = () => runWithWindowsExtensionDesktopOwner("local", signal.signal, () => factory({
      pluginId, pluginRoot: capture.pluginRoot, hostRoot: cwd, pluginDataDir, pluginSocketDir: join(cwd, "sockets"),
      userHome: cwd, aveHome: home, config: {}, hostApi: createNoopHostApiForTests(pluginId, manifest, pluginDataDir),
    }));
    try {
      if (outcome === "tamper") {
        expect(sealDirectory).toHaveBeenCalledOnce();
        const boundPath = sealDirectory.mock.calls[0]?.[0];
        if (!boundPath) throw new Error("Expected the retained stage to be sealed");
        expect(capture.pluginRoot.startsWith(`${cacheRoot}\\`)).toBe(true);
        expect(dirname(dirname(boundPath))).toBe(dirname(dirname(capture.pluginRoot)));
        expect(sealDirectory).toHaveBeenCalledWith(boundPath, boundPath, 0o500);
        // The host cache inherits the private grants (the user's and SYSTEM's) from the protected home.
        // Require a successful admission during capture, then inspect the on-disk grants independently.
        expect(heldHome || homeDaclReads.some(rows => rows?.[0]?.dacl !== undefined)).toBe(true);
        const [homeDacl] = windowsPathFacts.readWindowsDacls([home], { access: "sid-only" });
        expect(homeDacl?.currentUserSid).toBeTruthy();
        expect(homeDacl?.dacl).toMatchObject({
          owner: homeDacl?.currentUserSid,
          protected: true,
          nullDacl: false,
          aces: [homeDacl?.currentUserSid, "S-1-5-18"].map((sid) => ({ type: 0, flags: 3, mask: 0x1f01ff, sid })),
        });

        const ownerPipe = new PassThrough();
        const verdict = new PassThrough();
        const job = Object.assign(new EventEmitter(), {
          stdio: [ownerPipe, new PassThrough(), new PassThrough(), new PassThrough(), verdict],
        });
        const report = (kind: number, code: number) => {
          const bytes = Buffer.alloc(16);
          bytes.write("AVJ1");
          bytes.writeUInt32LE(kind, 4);
          bytes.writeUInt32LE(code, 12);
          return bytes;
        };
        const createInstruction = vi.fn(() => verdict.write(report(0, 0)));
        ownerPipe.on("data", createInstruction);
        ownerPipe.once("close", () => {
          verdict.end(report(2, 125));
          job.emit("exit", 125);
        });
        const spawnManaged = vi.spyOn(managedChildProcesses, "spawnManaged").mockImplementationOnce(() => {
          queueMicrotask(() => verdict.write(report(3, 0)));
          return job as unknown as ChildProcess;
        });
        const actual = await vi.importActual<typeof import("../windows-extension-job.js")>("../windows-extension-job.js");
        const mutateStage = vi.fn(() => {
          // Same-user rewrites outside the sandbox are out of scope for confinement.
          const input = join(capture.pluginRoot, shim);
          chmodSync(input, 0o600);
          writeFileSync(input, "tampered resource");
          chmodSync(input, 0o500);
        });
        vi.mocked(startWindowsExtensionJob).mockImplementationOnce(input => actual.startWindowsExtensionJob({
          ...input,
          beforeCreate: async () => {
            await input.beforeCreate?.();
            mutateStage();
          },
        }));
        try {
          const started = launch();
          await expect(started).rejects.toBeInstanceOf(MxcProcessContractError);
          await expect(started).rejects.toMatchObject({
            message: "Managed Windows extension launch was refused",
            cause: { message: "Local build generation identity changed" },
          });
          expect(mutateStage).toHaveBeenCalledOnce();
          expect(createInstruction).not.toHaveBeenCalled();
          expect(spawnManaged).toHaveBeenCalledOnce();
        } finally {
          spawnManaged.mockRestore();
        }
      } else {
        const child = await launch();
        try {
          expect(create).toHaveBeenCalledExactlyOnceWith(capture.pluginRoot);
          expect(create).toHaveReturnedWith("staged resource");
        } finally {
          await child.stop?.();
        }
        expect(runtime.spawn).toHaveBeenCalledOnce();
      }
      expect(ask).toHaveBeenCalledOnce();
    } finally {
      service.hostGone();
      await capture.release();
      _resetAveHomePrivacyForTest();
    }
  });

  it.each(["retry", "Reload", "unlink", "revoke"] as const)("settles a deferred linked entry after %s", async action => {
    const home = join(cwd, "p");
    vi.stubEnv("AVE_HOME", home);
    runtime.realDacls = true;
    await initializeAveHomeFixture(home);
    const limitation = setupProtectedNameLimitation();
    runtime.resourcePath = undefined;
    const supervisor = vi.spyOn(mxcExtensionProcess, "assertMxcExtensionSupervisorArtifacts").mockImplementation(() => {});
    const pluginId = "deferred-entry";
    const manifest = { id: pluginId, name: pluginId, entry: "entry.cjs", version: "1.0.0", description: "Fixture",
      requires: { hostProtocol: "5" }, tools: [] };
    const root = join(cwd, "source");
    mkdirSync(root);
    writeFileSync(join(root, "plugin.json"), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: pluginId, version: manifest.version, description: manifest.description,
      extensions: { [AVE_EXTENSION_NAMESPACE]: { displayName: "Fixture", entry: manifest.entry, tools: [] } },
    }));
    const reviewed = "module.exports = async () => ({ handlers: {} });";
    const sourceEntry = join(root, manifest.entry);
    writeFileSync(sourceEntry, reviewed);
    const bootstrap = join(cwd, "child.js");
    writeFileSync(bootstrap, "fixture bootstrap");
    mkdirSync(join(cwd, "storage"));
    const pluginDataDir = join(cwd, "data");
    const holder = hostJobFixture(() => service.hostGone());
    const service = servePluginChild(consumePluginChildInput(holder.job.stdin, holder.job.stdout), holder.job.stdout);
    void holder.stopping.promise.then(holder.verifyExit);
    const create = vi.fn();
    runtime.spawn.mockImplementation((admission: Parameters<typeof startWindowsExtensionJob>[0]) => {
      admission.assertCreate();
      create(readFileSync(join(admission.cwd, manifest.entry), "utf8"));
      return holder.job;
    });
    const registration = { assertCurrent: vi.fn(), dispose: vi.fn(), quarantine: vi.fn(), terminating: vi.fn() };
    const activity = createConversationActivityCoordinator();
    const store = new PluginArtifactStore({ installRoot: join(home, "i"), cacheRoot: join(home, "c") });
    let admitted: { instance: RuntimePlugin; localCapture: LocalExtensionStartBinding } | undefined;
    const extensions = new LocalExtensionExecution(store, {
      activateLocalArtifact: async ({ localCapture, assertPublicationAllowed }) => {
        const { capture } = localCapture;
        runtime.launchAccount = { cwd: capture.pluginRoot, elevated: false };
        try {
          const factory = createOutOfProcessPluginFactory({
            manifest, localCapture, principal: localExtensionPrincipal(capture.receipt.sourceBinding),
            launch: { kind: "entry", entryPath: join(capture.pluginRoot, manifest.entry) }, childEntryPath: bootstrap,
            registerSandboxEnvelope: () => registration, prepareMxcChild: async () => { throw limitation; },
          });
          const instance = await factory({
            pluginId, pluginRoot: capture.pluginRoot, hostRoot: cwd, pluginDataDir, pluginSocketDir: join(cwd, "sockets"),
            userHome: cwd, aveHome: home, config: {}, hostApi: createNoopHostApiForTests(pluginId, manifest, pluginDataDir),
          });
          assertPublicationAllowed();
          admitted = { instance, localCapture };
          return { result: undefined, completion: Promise.resolve(), retirement: Promise.resolve(), retirementDeferred: false };
        } catch (error) {
          await capture.release();
          throw error;
        } finally {
          runtime.launchAccount = undefined;
        }
      },
      retireLocalArtifact: async () => {
        await admitted?.instance.stop?.();
        await admitted?.localCapture.capture.release();
        admitted = undefined;
      },
      getRuntimeGenerationProjection: () => admitted as PluginRuntimeGenerationProjection | undefined,
    }, activity, new PluginContributionTrustStore("extensionEntry"), () => undefined, (_name, run) => run());
    const content = new LocalContent({
      activity, extensions, skills: new SkillStore({ userDir: join(home, "skills") }),
      prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
      agents: new AgentProfileStore({ userDir: join(home, "agents") }),
      policy: policySource(), checkFiles: async () => {}, onPublished: () => {},
    });
    const ask = vi.fn();
    answer("yes", ask);
    try {
      const source = await content.add(root, "plugins");
      const review = (await content.reload())[0]?.extensionBuilds?.[0];
      if (!review) throw new Error("Local extension review is missing");
      const decide = async () => true;
      expect(probeExtensionStart()).toBe("confined");
      await content.decideExtension(review.id, { kind: "extension", digest: review.digest, action: "use" }, undefined, decide);
      expect(listPendingExtensionStarts()).toHaveLength(1);
      expect(ask).not.toHaveBeenCalled();
      writeFileSync(sourceEntry, `${reviewed}\n// Edited source`);
      if (action === "Reload") await content.reload();
      if (action === "unlink") await content.detach(source.id);
      if (action === "revoke") {
        await content.decideExtension(review.id, { kind: "extension", digest: review.digest, action }, undefined, decide);
      }
      const session = { sessionId: "local", attended: true, abortSignal: signal.signal };
      await runWithWindowsExtensionDesktopOwner(session.sessionId, signal.signal, async () => {
        await settlePendingExtensionStarts(session);
        await settlePendingExtensionStarts(session);
      });
      expect(listPendingExtensionStarts()).toHaveLength(0);
      if (action === "retry") expect(create).toHaveBeenCalledExactlyOnceWith(reviewed);
      else expect(create).not.toHaveBeenCalled();
      expect(ask).toHaveBeenCalledTimes(action === "retry" ? 1 : 0);
    } finally {
      await content.close();
      await extensions.withdraw();
      service.hostGone();
      supervisor.mockRestore();
      __resetExtensionStartsForTest();
      _resetAveHomePrivacyForTest();
    }
  });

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
        workerStatus: { state: "unknown" },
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
    manager.setPluginGenerationAccess({ acquireExact: async () => ({ release: () => {} }) });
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

  it("refuses stdio MCP creation when the local package seal changes during handoff", async () => {
    const id = "local-package-seal";
    let sealed = true;
    const assertPackageCurrent = vi.fn(() => {
      if (!sealed) throw new Error("Local package seal changed");
    });
    const evidence = { generation: "local generation", commandDefinition: command,
      packageHash: "a".repeat(64), assertPackageCurrent };
    const governance = governanceWithPolicy(buildPolicy([stdioApproval(id, command)]));
    const client = new McpClient({ id, transport: "stdio", command, cwd, bundledPayloadRoot: cwd },
      governance, new ToolRegistry(), unusedNetworkFetch, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, evidence);
    const create = vi.fn();
    answer("yes", () => { expect(assertPackageCurrent).toHaveBeenCalled(); });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      sealed = false;
      admission.assertCreate();
      create();
      throw new Error("Fixture reached create");
    });

    await expect(runWithWindowsExtensionDesktopOwner("local", signal.signal, () => client.connect()))
      .rejects.toThrow("Local package seal changed");
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });

  it("remembers a local hook definition across text reload and refuses altered staged bytes", async () => {
    const home = join(cwd, "profile");
    vi.stubEnv("AVE_HOME", home);
    runtime.realDacls = true;
    await initializeAveHomeFixture(home);
    const mcp = new McpManager(new McpGovernance(join(cwd, "policy.json")), new ToolRegistry(), unusedNetworkFetch,
      join(home, "mcp.json"), undefined, undefined, { getSecret: async () => null, setSecret: async () => {}, deleteSecret: async () => {} });
    const hooks = new ScriptHookManager();
    const local = new LocalExecution(mcp, hooks, wirePackageGenerations(mcp, hooks), createConversationActivityCoordinator(), () => undefined);
    const hookDigest = "a".repeat(64);
    const script = (edit: string) => `const support = require("./support.json"); process.stdout.write(JSON.stringify({action:"allow",reason:support})); // ${edit}`;
    const candidate = (program: string, text: string): LocalExecutionCandidate => ({
      name: "local-hook", path: cwd, version: "1.0.0",
      source: {
        sourceId: "linked-source", source: "linked", scope: "profile",
        receiptScope: { child: "", physicalPath: cwd }, isCurrent: () => true, refreshPolicy: async () => {},
      },
      content: { kind: "agent-plugin",
        mcpSubjects: { waiting: "mcp.json#waiting" },
        files: [{ path: "hook.cjs", data: Buffer.from(program) }, { path: "prompts/review.md", data: Buffer.from(text) },
          { path: "support.json", data: Buffer.from('"staged"') }],
        components: { skills: [], prompts: [], agents: [], routineTemplates: [],
          hooks: [{ event: "pre", command: ["node", "$" + "{PLUGIN_ROOT}/hook.cjs"], digest: hookDigest, timeoutMs: 2_000 }],
          mcpServers: { waiting: { transport: "http", url: "https://example.test/mcp", digest: "b".repeat(64) } },
        },
      },
    });
    const approveHook = async () => {
      const review = local.reviews("linked-source")[0];
      if (!review) throw new Error("Local hook review is missing");
      await local.approve(review.previewId, [{ kind: "hook", index: 0, digest: hookDigest }], undefined, signal.signal);
    };
    const runHook = async (elevated = false) => {
      const configDir = hooks.hooksOfType("pre")[0]?.configDir;
      if (!configDir) throw new Error("Local hook working directory is missing");
      runtime.launchAccount = { cwd: configDir, elevated };
      try {
        return await runWithWindowsExtensionDesktopOwner("local", signal.signal, () =>
          hooks.runPreToolUse({ toolName: "fs_write", source: "builtin", category: "write", input: {},
            sessionId: "local", trustOrigin: "user-keyboard" }, { cwd }));
      } finally {
        runtime.launchAccount = undefined;
      }
    };
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(async ([request]) =>
      new Map([[approvalKey(request), "trust-definition"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    const create = vi.fn();
    const allow = async ({ assertCreate, cwd: workingDirectory, args }: Parameters<typeof startWindowsExtensionJob>[0]) => {
      await assertCreate();
      create();
      const fixture = hostJobFixture();
      fixture.job.stdout.end(execFileSync(process.execPath, [...args], { cwd: workingDirectory, encoding: "utf8" }));
      fixture.job.stderr.end();
      fixture.verifyExit();
      return fixture.job;
    };
    runtime.spawn.mockImplementation(allow);

    try {
      await local.replace(candidate(script("first"), "First text"), signal.signal);
      await approveHook();
      expect((await runHook(true)).results[0]?.reason).toBe("sandbox unavailable: Trusted Windows extension start was refused");
      expect(ask).not.toHaveBeenCalled();
      expect(runtime.spawn).not.toHaveBeenCalled();
      expect((await runHook()).results[0]?.reason).toBe("staged");
      expect(ask).toHaveBeenCalledOnce();
      expect(runtime.revisions.size).toBe(1);

      await local.replace(candidate(script("first"), "Second text"), signal.signal);
      expect((await runHook()).results[0]?.reason).toBe("staged");
      expect(ask).toHaveBeenCalledOnce();

      await local.replace(candidate(script("second"), "Second text"), signal.signal);
      await approveHook();
      expect((await runHook()).results[0]?.reason).toBe("staged");
      expect(ask).toHaveBeenCalledTimes(2);
      expect(runtime.revisions.size).toBe(2);

      const authority = hooks.hooksOfType("pre")[0]?.owner?.localExecution;
      if (!authority) throw new Error("Local hook generation is missing");
      // Change the sealed package copy, outside the dispatcher's image and script snapshots.
      const staged = join(dirname(authority.componentDir("hook", "0")), "package", "hook.cjs");
      runtime.spawn.mockImplementationOnce((admission: Parameters<typeof startWindowsExtensionJob>[0]) => {
        chmodSync(staged, 0o600);
        writeFileSync(staged, script("edited"));
        return allow(admission);
      });
      expect((await runHook()).results[0]?.reason).toContain("Local generation bytes changed");
      expect(ask).toHaveBeenCalledTimes(2);
      expect(runtime.spawn).toHaveBeenCalledTimes(4);
      expect(create).toHaveBeenCalledTimes(3);
    } finally {
      await local.close();
      await mcp.disconnectAll();
      _resetAveHomePrivacyForTest();
    }
  });

  it.each(["hook", "entry child"] as const)("asks again when the %s definition changes during its card", async caller => {
    const version = "1.0.0";
    const entry = join(cwd, `plugin-${version}.js`);
    const run = caller === "hook" ? () => pluginHookFixture("edited-hook").run("local")
      : () => pluginChildFixture("edited-child").run(version);
    const keys: string[] = [];
    const create = vi.fn();
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(async ([request]) => {
      const key = approvalKey(request);
      keys.push(key);
      if (keys.length === 1) {
        writeFileSync(caller === "hook" ? command : entry, "changed fixture bytes");
        return new Map([[key, "yes"]]);
      }
      return new Map(keys.slice(0, 1).map(oldKey => [oldKey, "yes"]));
    });
    runtime.spawn.mockImplementation(async ({ assertCreate }: { assertCreate(): void }) => {
      assertCreate();
      create();
      throw new Error("Unexpected target creation");
    });
    setExtensionStartAsker({ ask, notify: () => {} });

    await Promise.resolve().then(async () => { await run(); }).catch(() => undefined);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(new Set(keys).size).toBe(2);
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["command", "image", "argv", "environment", "cwd", "source", "generation", "package"] as const)(
    "rejects the old decision and asks again when %s changes during handoff",
    async field => {
      const launch: TestLaunch = input();
      const nextCwd = join(cwd, "replacement");
      mkdirSync(nextCwd);
      const changes: Record<Exclude<typeof field, "image">, Partial<WindowsExtensionDefinition>> = {
        command: { commandDefinition: "changed spelling" },
        argv: { args: ["--changed"] },
        environment: { environment: { FIXTURE: "changed" } },
        cwd: { cwd: nextCwd },
        source: { source: "changed source" },
        generation: { generation: "changed generation" },
        package: { packageHash: "b".repeat(64) },
      };
      const retire = vi.fn(async () => {
        if (field === "image") writeFileSync(command, "replacement image");
        else Object.assign(launch, changes[field]);
      });
      const keys: string[] = [];
      const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(async ([request]) => {
        keys.push(approvalKey(request));
        return new Map(keys.slice(0, 1).map(oldKey => [oldKey, "yes"]));
      });
      const create = vi.fn();
      runtime.spawn.mockImplementation(async ({ beforeCreate, assertCreate }: { beforeCreate(): Promise<void>; assertCreate(): void }) => {
        await beforeCreate();
        assertCreate();
        create();
        throw new Error("Unexpected target creation");
      });
      setExtensionStartAsker({ ask, notify: () => {} });

      await expect(begin(launch, retire)).rejects.toThrow();
      expect(retire).toHaveBeenCalledOnce();
      expect(ask).toHaveBeenCalledTimes(2);
      expect(new Set(keys).size).toBe(2);
      expect(runtime.spawn).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
    },
  );

  it.each(["unchanged", "checking"] as const)("rechecks an approved ordinary plugin hook at creation (%s)", async readiness => {
    runtime.typedPlatformAbsence = false;
    runtime.legacyTarget = command;
    const reachedSpawn = "Fixture reached hook spawn";
    runtime.legacySpawn.mockReset().mockImplementation(() => { throw new Error(reachedSpawn); });
    setPluginWorkerConfinementRequestedAtBoot(true);
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: cwd, sid: "S-1-5-21-1000" });
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(
      async starts => new Map(starts.map(start => [start.key, "yes"])),
    );
    setExtensionStartAsker({ ask, notify: () => {} });
    const refreshAllowed = vi.fn(async () => {
      await Promise.resolve();
      expect(ask).toHaveBeenCalledOnce();
      if (readiness === "checking") runtime.readiness = "checking";
    });
    try {
      const result = await turnExtensionPolicyContext.run({ allowExternalHooks: true }, () => runOneHookScript({
        id: "ordinary-hook", hookType: "pre", command: [command], hookPath: command, configDir: cwd,
        pluginOwner: { pluginId: "fixture", pluginVersion: "1.0.0", localId: "pre", fingerprint: "fixture",
          activationId: "active", generationId: "installed" },
        isPluginActivationCurrent: () => true,
      }, { hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: {},
        sessionId: "ordinary-hook", trustOrigin: "user-keyboard" },
      { cwd, authorizeCommand: async () => ({ decision: "allow", reason: "fixture approval", refreshAllowed }) }));

      expect(ask).toHaveBeenCalledOnce();
      expect(refreshAllowed).toHaveBeenCalledOnce();
      expect(runtime.spawnHolder).not.toHaveBeenCalled();
      expect(runtime.spawn).not.toHaveBeenCalled();
      expect(runtime.legacySpawn).toHaveBeenCalledTimes(readiness === "checking" ? 0 : 1);
      expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining(
        readiness === "checking" ? new MxcExtensionReadinessRefusedError().message : reachedSpawn,
      ) });
    } finally {
      runtime.legacyTarget = undefined;
      runtime.typedPlatformAbsence = true;
      runtime.legacySpawn.mockReset();
      setPluginWorkerConfinementRequestedAtBoot(false);
      _resetAveHomePrivacyForTest();
      __resetExtensionStartsForTest();
    }
  });

  it("holds a failed legacy plugin hook after a process error until direct-child close", async () => {
    const id = "failed-legacy-hook";
    const { run } = pluginHookFixture(id);
    const started = deferred<void>();
    const child = Object.assign(new EventEmitter(), {
      pid: 1500, exitCode: null, signalCode: null, kill: vi.fn(),
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    child.stdin.once("data", () => started.resolve());
    runtime.legacyTarget = command;
    runtime.typedPlatformAbsence = false;
    runtime.legacySpawn.mockReturnValueOnce(child);
    const invocation = run("local");
    const close = () => child.emit("close", 1, null);
    try {
      await Promise.race([started.promise, invocation]);
      expect(runtime.legacySpawn).toHaveBeenCalledOnce();
      child.emit("error", new Error("Fixture hook process fault"));
      await expect(invocation).resolves.toMatchObject({ reason: expect.stringContaining("Fixture hook process fault") });

      const next = openWindowsExtensionAttempt(windowsExtensionKey("plugin-hook", id, "PreToolUse"));
      try {
        next.enterHost();
        expect(() => next.assertPrepare("host")).toThrow("Trusted Windows extension start was refused");
        child.emit("exit", 1, null);
        expect(() => next.assertPrepare("host")).toThrow("Trusted Windows extension start was refused");
        close();
        await Promise.resolve();
        expect(() => next.assertPrepare("host")).not.toThrow();
      } finally {
        next.abandon();
      }
    } finally {
      close();
      runtime.legacyTarget = undefined;
      runtime.typedPlatformAbsence = true;
      runtime.legacySpawn.mockReset();
      await invocation;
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
    runtime.manualBeforeCreate = true;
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
    try {
      let prepared: Awaited<ReturnType<typeof prepare>>;
      if (closing) {
        // An explicit unload owns the slot until exit. A new activation must retry after proof.
        const retirement = manager.disconnectBundledGeneration(pluginId, "first");
        try {
          await Promise.race([stopping.promise, retirement]);
          await expect(prepare(second)).rejects.toThrow("mcp-stop-timeout");
          expect(calls).toEqual(["create incumbent", "stop incumbent"]);
          expect(runtime.spawn).not.toHaveBeenCalled();
        } finally {
          verifyExit.resolve();
          if (verified) await retirement;
          else await expect(retirement).rejects.toThrow("mcp-stop-unverified");
        }
        if (!verified) {
          await expect(prepare(project("third"))).rejects.toThrow("mcp-stop-unverified");
          runtime.ready = true;
          await expect(prepare(first)).rejects.toThrow("mcp-stop-unverified");
          await expect(prepare(project("fourth"))).rejects.toThrow("mcp-stop-unverified");
          expect(runtime.spawnHolder).toHaveBeenCalledOnce();
          expect(runtime.spawn).not.toHaveBeenCalled();
          expect(calls).toEqual(["create incumbent", "stop incumbent", "lose incumbent exit report"]);
          return;
        }
        prepared = await prepare(second);
      } else {
        const replacement = prepare(second);
        try {
          await Promise.race([stopping.promise, replacement]);
          expect(calls).toEqual(["create incumbent", "stop incumbent"]);
        } finally {
          verifyExit.resolve();
          prepared = await replacement;
        }
      }
      manager.publishBundledGeneration(prepared);
      expect(isMcpServerWrapped(first.serverId)).toBe(false);
      expect(prepared.degraded).toEqual([]);
      expect(prepared.records.map(record => record.projection.serverId)).toEqual([second.serverId]);
      expect(calls).toEqual(["create incumbent", "stop incumbent", "verify incumbent exit", "create replacement"]);
      if (successor === "mxc") {
        expect(runtime.spawn).toHaveBeenCalledOnce();
        expect(runtime.spawnHolder).toHaveBeenCalledOnce();
      }
    } finally {
      verifyExit.resolve();
      await manager.disconnectBundledGeneration(pluginId, "second");
      if (!closing) await manager.disconnectBundledGeneration(pluginId, "first");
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

    await expect(prepare(first)).rejects.toThrow("mcp-stop-unverified");
    expect(runtime.spawn).toHaveBeenCalledOnce();
    runtime.ready = true;
    await expect(prepare(second)).rejects.toThrow("mcp-stop-unverified");
    expect(runtime.spawnHolder).not.toHaveBeenCalled();
    await expect(manager.disconnectBundledGeneration(pluginId, "first")).rejects.toThrow("mcp-stop-unverified");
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
      .mockImplementationOnce(async ([request]) => new Map([[approvalKey(request), "trust-definition"]]))
      .mockImplementation(async ([request]) => new Map([[approvalKey(request), "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      await admission.assertCreate();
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
      .mockImplementation(async ([request]) => new Map([[approvalKey(request), "yes"]]));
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

  it.each((["plugin child", "stdio MCP", "plugin hook"] as const).flatMap(kind =>
    (["trust revocation", "window loss", "stop"] as const).map(loss => ({ kind, loss }))))(
    "sends no create instruction for a trusted $kind after $loss", async ({ kind, loss }) => {
      const id = "trusted-start-loss";
      const child = kind === "plugin child" ? pluginChildFixture(id) : undefined;
      const hook = kind === "plugin hook" ? pluginHookFixture(id) : undefined;
      const start = async (): Promise<unknown> => child ? child.run("1.0.0") : hook ? hook.run("local")
        : runWithWindowsExtensionDesktopOwner("local", signal.signal, () => new McpClient(
            { id, transport: "stdio", command, cwd }, governanceWithPolicy(buildPolicy([stdioApproval(id, command)])),
            new ToolRegistry(), unusedNetworkFetch).connect());
      // A hook reports its failed start as a denial. The other starts reject.
      const settle = async () => { await start().catch(() => undefined); };
      const asked = vi.fn();
      const create = vi.fn();
      let lose = () => {};
      answer("trust-definition", asked);
      runtime.spawn.mockImplementation(async ({ assertCreate }: { assertCreate(): void }) => {
        lose();
        await assertCreate();
        create();
        throw new Error("Fixture reached create");
      });
      await settle();
      expect(create).toHaveBeenCalledOnce();
      expect(runtime.revisions.size).toBe(1);

      lose = {
        "trust revocation": revokeWindowsExtensionTrust,
        "window loss": () => { desktopSurface = undefined; },
        stop: () => signal.abort(),
      }[loss];
      await settle();
      expect(runtime.spawn).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenCalledOnce();
      expect(asked).toHaveBeenCalledOnce();
    },
  );

  it("sends zero create instructions for a flagged interpreter script denied at admission", async () => {
    const image = join(cwd, "node.exe");
    const script = join(cwd, "server.js");
    writeFileSync(image, "fixture image");
    writeFileSync(script, "fixture script");
    runtime.deniedPaths = [script];
    const ask = vi.fn(async () => new Map<string, "yes">());
    setExtensionStartAsker({ ask, notify: () => {} });
    await expect(begin({ ...input(), command: image, args: ["--no-warnings", "server.js"] })).rejects.toThrow();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it.each(["before the card", "while the card waits"])("names the saved rule that closes what a start without isolation needs (%s)", async when => {
    const rule = `Read(${cwd.replaceAll("\\", "/")}/**)`;
    const save = () => bindExtensionFileDenies(async () => [savedFileDenies(cwd, [{ pattern: rule, action: "deny" }])].filter(denies => denies !== undefined));
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>().mockImplementation(async ([request]) => {
      save();
      return new Map([[approvalKey(request), "yes"]]);
    });
    setExtensionStartAsker({ ask, notify: () => {} });
    if (when === "before the card") save();
    await expect(begin(input())).rejects.toThrow(rule);
    expect(ask).toHaveBeenCalledTimes(when === "before the card" ? 0 : 1);
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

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
      .mockImplementation(async ([request]) => new Map([[approvalKey(request), "yes"]]));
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
      .mockImplementation(async ([request]) => new Map([[approvalKey(request), "no"]]));
    setExtensionStartAsker({ ask, notify: () => {} });

    await expect(begin({ ...input(), command: image, args: [...args] })).rejects.toThrow();
    expect(ask).toHaveBeenCalledOnce();
  });

  function setupProtectedNameLimitation() {
    runtime.ready = true;
    runtime.resourcePath = cwd;
    mkdirSync(join(cwd, "app.asar.unpacked", "node_modules"), { recursive: true });
    const deny = join(cwd, ".ave", "commands");
    const limitation = new MxcProtectedNameLimitationError(new MxcWritableDenyAncestorError(deny, cwd), [
      { denied: deny, grant: cwd, kind: "required-protected-name", denyRows: [], identities: [] },
    ]);
    startMxc.mockRejectedValue(limitation);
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
    runtime.spawnHolder.mockImplementation(async (holder: {
      command: string;
      args: readonly string[];
      baseEnv: Readonly<Record<string, string>>;
      allowExternalImageLimitation?: boolean;
    }) => {
      const image = resolveHostProgram(holder.command, holder.baseEnv);
      resolved.push(image);
      if (cause === "protected-name") throw limitation;
      if (!holder.allowExternalImageLimitation) throw new MxcImagePathUnverifiedError();
      throw new MxcExternalImageLimitationError(image);
    });
    const descriptions: string[] = [];
    setExtensionStartAsker({
      ask: async ([request]) => {
        if (!request?.trustedWindows) throw new Error("Expected a trusted Windows card");
        descriptions.push(request.trustedWindows.command);
        if (descriptions.length === 2) return new Map([[request.key, "no"]]);
        if (cause === "external-image") expect(request?.trustedWindows?.reason).toBe("image-path-unverified");
        if (cause === "protected-name") writeFileSync(otherImage, "second fixture image");
        return new Map([[approvalKey(request), "yes"]]);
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
    expect(descriptions).toEqual([approvedImage, otherImage]);
    expect(resolved).toEqual([approvedImage, otherImage]);
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(writeAvjc).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(Error);
  });

  it("keeps the ordinary system node.exe refusal for headless MCP", async () => {
    setupProtectedNameLimitation();
    const image = join(cwd, "node.exe");
    writeFileSync(image, "fixture image");
    vi.stubEnv("PATH", cwd);
    runtime.spawnHolder.mockImplementationOnce(async (holder: { allowExternalImageLimitation?: boolean }) => {
      if (holder.allowExternalImageLimitation) throw new MxcExternalImageLimitationError(image);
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
    { kind: "unattended owner", policy: { start: COMMAND_LINE } },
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
      if (kind === "backend ineligible") {
        runtime.ready = false;
        runtime.readiness = "rejected";
      }
      throw limitation;
    });
    if (kind === "no desktop surface") {
      configureWindowsExtensionDesktop({ secrets: async () => { throw new Error("Unexpected secret read"); },
        surface: () => undefined });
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

  it("refuses to spend a limitation approval after the published route is withdrawn", async () => {
    const limitation = setupProtectedNameLimitation();
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementation(async ([request]) => new Map([[approvalKey(request), "yes"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    const create = vi.fn();
    runtime.spawn.mockImplementation(async ({ assertCreate }: { assertCreate(): void }) => {
      runtime.ready = false;
      runtime.readiness = "rejected";
      assertCreate();
      create();
      throw new Error("Fixture reached create");
    });

    await expect(begin({ ...input(), limitation })).rejects.toMatchObject({ code: limitation.code });
    expect(ask).toHaveBeenCalledOnce();
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses saved host trust after a configured write deny overlaps the protected name", async () => {
    const limitation = setupProtectedNameLimitation();
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>()
      .mockImplementation(async ([request]) => new Map([[approvalKey(request), "trust-definition"]]));
    setExtensionStartAsker({ ask, notify: () => {} });
    const create = vi.fn();
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      await admission.assertCreate();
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

  it.each<{ kind: string; policy: TurnExtensionPolicy }>([
    { kind: "headless", policy: { allowExternalHooks: true, headless: true } },
    { kind: "remote", policy: { allowExternalHooks: true,
      remoteControllerAuthority: { kind: "tailnet-controller", actorId: "tailnet:fixture" } } },
    { kind: "local desktop", policy: { allowExternalHooks: true } },
  ])("keeps isolation-off stdio MCP on the ordinary route for $kind", async ({ kind, policy }) => {
    runtime.extensionPlan = planWindowsExtensionHolder({
      requested: false, mxc: { state: "unavailable", reason: "container-unavailable" },
    });
    runtime.legacyTarget = command;
    const legacyReached = new Error("Fixture reached the ordinary start");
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

  it.each(["checking", "rejected"] as const)("keeps a separate %s refusal ahead of platform absence", async blocker => {
    runtime.readiness = blocker;
    const ask = vi.fn(async () => new Map<string, "no">());
    setExtensionStartAsker({ ask, notify: () => {} });
    const candidate = windowsExtensionPlatformCandidate();
    await expect(begin()).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
    expect(candidate).toBe(false);
  });

  it.each([
    "all prerequisites", "required isolation", "confined ancestor",
    "incomplete probe", "undocumented absence", "missing helper", "residual account state",
  ] as const)("offers only with a completed typed platform probe and eligible confinement (%s)", async prerequisite => {
    runtime.realEvidence = true;
    const launch = {
      ...input(),
      isolation: prerequisite === "required isolation" ? "required" as const : "optional" as const,
      confinedAncestor: prerequisite === "confined ancestor",
    };
    if (prerequisite === "incomplete probe") runtime.probeContainer.mockRejectedValueOnce(new Error("Probe was interrupted"));
    if (prerequisite === "undocumented absence") runtime.probeContainer.mockResolvedValueOnce({
      ...runtime.unavailableMxc.mxc, baseContainerApiPresent: false,
    });
    if (prerequisite === "missing helper") runtime.probeContainer.mockResolvedValueOnce({
      state: "unavailable", reason: "binary-missing", windowsBuild: null, detail: "Fixture helper is absent",
    });
    if (prerequisite === "residual account state") {
      runtime.probeAccount.mockResolvedValue({ errors: [], warnings: [] });
    }
    const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(
      async requests => new Map(requests.map(request => [request.key, "no"])),
    );
    setExtensionStartAsker({ ask, notify: () => {} });

    await expect(begin(launch)).rejects.toThrow();
    const offersTrustedHost = prerequisite === "all prerequisites" || prerequisite === "residual account state";
    expect(ask).toHaveBeenCalledTimes(offersTrustedHost ? 1 : 0);
    if (offersTrustedHost) {
      expect(ask).toHaveBeenCalledWith([expect.objectContaining({
        trustedWindows: {
          source: launch.source,
          command: launch.command,
          argv: launch.args,
          cwd: launch.cwd,
          reason: "mxc-base-container-unavailable",
        },
      })], expect.anything());
      expect(startMxc).not.toHaveBeenCalled();
      expect(runtime.accountSpawn).not.toHaveBeenCalled();
    }
    expect(runtime.probeAccount).not.toHaveBeenCalled();
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("routes stdio MCP through ordinary consent when typed incompatibility is unavailable", async () => {
    runtime.typedPlatformAbsence = false;
    setPluginWorkerConfinementRequestedAtBoot(true);
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: cwd, sid: "S-1-5-21-1000" });
    runtime.legacyTarget = command;
    runtime.legacySpawn.mockReset().mockImplementation(() => { throw new Error("Fixture reached the ordinary start"); });
    const policyPath = join(cwd, "policy.json");
    writeFileSync(policyPath, JSON.stringify(buildPolicy([])));
    const config = { id: "runtime-unavailable", transport: "stdio", command, cwd } as const;
    writeFileSync(join(cwd, "servers.json"), JSON.stringify({ servers: [config] }));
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
        genericPrompts: ask.mock.calls.length, ordinaryStarts: runtime.legacySpawn.mock.calls.length,
        trustedStarts: runtime.spawn.mock.calls.length,
      }).toEqual({ genericPrompts: 1, ordinaryStarts: 1, trustedStarts: 0 });
      expect(ask.mock.calls[0]?.[0][0]?.trustedWindows).toBeUndefined();
    } finally {
      runtime.legacyTarget = undefined;
      runtime.typedPlatformAbsence = true;
      __resetExtensionStartsForTest();
      _resetAveHomePrivacyForTest();
    }
  });

  it("refuses a container-admitted descendant before either Windows spawn", async () => {
    const ordinary = vi.fn();
    const managed = vi.fn();
    const start = input();
    const attempt = openWindowsExtensionAttempt(windowsExtensionKey(start.kind, null, start.componentId));
    try {
      await expect(startWindowsExtension({ ...start, confinedAncestor: true, attempt }, {
        mxcSelected: () => false, ordinary, managed,
      })).rejects.toThrow("Trusted Windows extension start was refused");
    } finally {
      attempt.abandon();
    }
    expect(ordinary).not.toHaveBeenCalled();
    expect(managed).not.toHaveBeenCalled();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(runtime.spawnHolder).not.toHaveBeenCalled();
  });

  it("uses typed absence for exact trust even with a residual account", async () => {
    runtime.account.refresh.mockResolvedValue({ epoch: 1, state: "operational" });
    answer("yes");
    runtime.spawn.mockImplementation(async ({ assertCreate }: { assertCreate(): void }) => {
      assertCreate();
      throw new Error("Reached approved create");
    });
    await expect(begin()).rejects.toThrow("Reached approved create");
    expect(runtime.account.refresh).not.toHaveBeenCalled();
  });

  it("withdraws a host start when platform absence changes before creation", async () => {
    const createTarget = vi.fn();
    answer("yes");
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      runtime.typedPlatformAbsence = false;
      admission.assertCreate();
      createTarget();
      throw new Error("Fixture received create instruction");
    });
    await expect(begin()).rejects.toThrow("Trusted Windows extension start was refused");
    expect(runtime.account.refresh).not.toHaveBeenCalled();
    expect(createTarget).not.toHaveBeenCalled();
  });

  it.each(["failed probe", "superseded receipt"] as const)("refuses a host start after approval with a %s", async loss => {
    runtime.realEvidence = true;
    const createTarget = vi.fn();
    const onApproval = vi.fn(() => {
      if (loss === "failed probe") runtime.probeContainer.mockRejectedValueOnce(new Error("Fixture probe failed"));
    });
    answer("yes", onApproval);
    runtime.spawn.mockImplementation(async (admission: { assertCreate(): void }) => {
      expect(runtime.probeContainer).toHaveBeenCalledTimes(2);
      if (loss === "superseded receipt") {
        const replacement = await WINDOWS_BACKEND_EVIDENCE.container.refresh();
        expect(replacement).toMatchObject({ state: "absent", platformIncompatibility: "mxc-base-container-unavailable" });
        expect(replacement && WINDOWS_BACKEND_EVIDENCE.container.isCurrent(replacement)).toBe(true);
      }
      expect(windowsExtensionPlatformCandidate()).toBe(true);
      admission.assertCreate();
      createTarget();
      throw new Error("Fixture received create instruction");
    });

    await expect(begin()).rejects.toThrow("Trusted Windows extension start was refused");
    expect(onApproval).toHaveBeenCalledOnce();
    expect(runtime.spawn).toHaveBeenCalledOnce();
    expect(runtime.probeContainer).toHaveBeenCalledTimes(loss === "failed probe" ? 2 : 3);
    expect(createTarget).not.toHaveBeenCalled();
  });

  it("reviews a packaged bootstrap and refuses a change to its member bytes", async () => {
    const archive = join(cwd, "app.asar");
    const entry = join(archive, "dist", "plugin-child-main.js");
    const previousNoAsar = process.noAsar;
    // The archive identity is backed by a plain file, and the member bytes come from the fixture.
    process.noAsar = true;
    try {
      writeFileSync(archive, "archive");
      const bootstrap = { path: entry, contents: "reviewed bootstrap" };
      runtime.bootstrap = bootstrap;
      const mutate = vi.fn(() => { bootstrap.contents = "changed bootstrap"; });
      const ask = vi.fn<NonNullable<Parameters<typeof setExtensionStartAsker>[0]>["ask"]>(async ([request]) => {
        if (!request) throw new Error("Expected a trusted Windows card");
        if (!mutate.mock.calls.length) { mutate(); return new Map([[request.key, "yes"]]); }
        return new Map([[request.key, "no"]]);
      });
      setExtensionStartAsker({ ask, notify: () => {} });
      runtime.spawn.mockImplementation(async ({ assertCreate }: { assertCreate(): void }) => { assertCreate(); throw new Error("Unexpected target"); });
      const start = { ...input(), kind: "plugin-child" as const, args: [entry], scripts: [entry], bootstrapArchive: archive };
      await expect(begin(start)).rejects.toThrow();
      expect(mutate).toHaveBeenCalledOnce();
      expect(ask).toHaveBeenCalledTimes(2);
      expect(runtime.spawn).toHaveBeenCalledOnce();
    } finally {
      process.noAsar = previousNoAsar;
    }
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
    expect(serialized).toContain(`${prefix}first`);
    expect(serialized).toContain(`${prefix}second`);
  });


});
