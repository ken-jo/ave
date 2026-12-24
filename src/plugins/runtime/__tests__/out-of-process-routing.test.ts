vi.mock("../../../shared/windows-path-facts.js", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../../shared/windows-configuration-handles.js", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

/** Every instantiation path uses the same routing decision and records its resolved launch without importing plugin code in main. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutOfProcessPluginSpec } from "../../isolation/out-of-process-plugin.js";

const factory = vi.hoisted(() => ({
  specs: [] as OutOfProcessPluginSpec[],
  /** Record launch specs instead of spawning when only routing is under test. */
  recordOnly: false,
}));
const sandbox = vi.hoisted(() => ({ active: false }));

vi.mock("../../isolation/out-of-process-plugin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../isolation/out-of-process-plugin.js")>();
  return {
    ...actual,
    createOutOfProcessPluginFactory: (spec: Parameters<typeof actual.createOutOfProcessPluginFactory>[0]) => {
      factory.specs.push(spec);
      if (factory.recordOnly) return async () => ({ handlers: {} });
      return actual.createOutOfProcessPluginFactory(spec);
    },
  };
});
vi.mock("../../../permissions/os-sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../permissions/os-sandbox.js")>();
  return { ...actual, isOsSandboxActive: () => sandbox.active };
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime, createNoopHostApiForTests } from "../../runtime.js";
import type { PluginIntegrityEvidence } from "../index.js";
import type { PluginManifest, RuntimePluginFactory } from "../../types.js";
import type { PluginLoadArm } from "../types.js";
import { ProcessEntryRequiresPinnedArtifactError, ProcessEntryUnconfinedError } from "../../process-entry.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { pluginChildEntryPath } from "../../../__tests__/support/plugin-child-entry.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { writePermissionSettingsFixture } from "../../../__tests__/support/permission-settings-fixture.js";
import { initializeAveHomeFixture } from "../../../__tests__/support/ave-home-privacy.js";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import * as directoryReadGrantStore from "../../../permissions/plugin-directory-read-grant-store.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../../shared/ave-home.js";
import { windowsSubstrateFor } from "../../../boot/steps/windows-sandbox-plan.js";
import { createBoundHostApiDispatchTable } from "../../isolation/bound-host-api-table.js";
import { createValidationHost } from "../../../__tests__/support/plugin-validation/validation-host.js";
import {
  __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest, setPluginWorkerConfinementRequestedAtBoot, setWindowsSandboxSubstrate,
} from "../../../permissions/sandbox-capability.js";

const HOST_ROOT = "/tmp/ave-out-of-process-routing";
const PLUGIN_ID = "routingmatrixfixture";
const SHA = "a".repeat(64);

type FactorySource = { kind: "entry"; resolvedEntryPath: string } | { kind: "process" };

interface LifecycleRouting {
  importPluginFactoryForLifecycle(
    pluginId: string,
    source: FactorySource,
    manifest: PluginManifest,
    verified: PluginIntegrityEvidence | undefined,
  ): Promise<{ createPlugin: RuntimePluginFactory; arm: PluginLoadArm }>;
}

function routing(): LifecycleRouting {
  return new PluginRuntime({
    encryption: unavailableSecretEncryption,
    childEntryPath: pluginChildEntryPath(),
    hostRoot: HOST_ROOT,
    manifestPaths: [],
    createHostApi: createNoopHostApiForTests,
  }) as unknown as LifecycleRouting;
}

const ENTRY_MANIFEST: PluginManifest = {
  id: PLUGIN_ID,
  name: PLUGIN_ID,
  version: "1.0.0",
  entry: "plugin.mjs",
  description: "a plugin used to observe which arm the lifecycle chose",
  requires: { hostProtocol: "5" },
  tools: [],
};

const PROCESS_MANIFEST: PluginManifest = {
  id: PLUGIN_ID,
  name: PLUGIN_ID,
  version: "1.0.0",
  process: { command: "./bin/plugin" },
  requires: { minAppVersion: "0.13.0", hostProtocol: "5" },
  description: "a process plugin used to observe which arm the lifecycle chose",
  tools: [],
};

const SOURCE_KINDS = ["official", "managed", "custom", "direct"] as const;
const RUNGS = ["release", "archive", "tree", "folder", "legacy"] as const;
const INSTALL_SOURCES = ["user", "local-dev", "admin", "dev-link"] as const;
type SourceKind = (typeof SOURCE_KINDS)[number];
type Rung = (typeof RUNGS)[number];
type InstallSource = (typeof INSTALL_SOURCES)[number];

interface RegistryRow {
  installSource: InstallSource;
  origin?: { sourceKind: SourceKind; rung: Rung };
}

function label(row: RegistryRow): string {
  return row.origin
    ? `${row.installSource}/${row.origin.sourceKind}/${row.origin.rung}`
    : `${row.installSource}/origin-less`;
}

/** Each activation supplies the source and rung evidence its own receipt verification established. */
function evidenceFor(row: RegistryRow): PluginIntegrityEvidence | undefined {
  if (row.installSource === "local-dev" || row.installSource === "dev-link") {
    return { installSource: "local-dev", signerKeyId: null, artifactSha256: null, rung: null, sourceOrigin: null };
  }
  if (!row.origin) return undefined;
  switch (row.origin.rung) {
    case "folder":
      return { installSource: "folder", signerKeyId: null, artifactSha256: SHA, rung: "folder", sourceOrigin: null };
    case "legacy":
      return { installSource: "marketplace", signerKeyId: null, artifactSha256: null, rung: null, sourceOrigin: null };
    default:
      return {
        installSource: "git",
        signerKeyId: null,
        artifactSha256: SHA,
        rung: row.origin.rung,
        sourceOrigin: row.origin.sourceKind,
      };
  }
}

const EVERY_ROW: RegistryRow[] = INSTALL_SOURCES.flatMap((installSource) => [
  { installSource },
  ...SOURCE_KINDS.flatMap((sourceKind) => RUNGS.map((rung) => ({ installSource, origin: { sourceKind, rung } }))),
]);

const PLATFORMS = ["darwin", "linux", "win32"] as const;
const hostPlatform = process.platform;

function processGeneration(): { root: string; dataDir: string } {
  const root = mkdtempSync(join(tmpdir(), "routing-process-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "plugin"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  return { root, dataDir };
}

beforeEach(() => {
  factory.specs.length = 0;
  factory.recordOnly = false;
  sandbox.active = false;
});
afterEach(() => setProcessPlatform(hostPlatform));

describe("(i) every entry manifest routes to a child", () => {
  it("adds no directory read root when the installation has a stored grant but the manifest has no capability", async () => {
    const root = mkdtempSync(join(tmpdir(), "routing-directory-read-"));
    const home = join(root, "home");
    const previousHome = process.env.AVE_HOME;
    const grant = {
      pluginId: PLUGIN_ID,
      workerId: "index-worker",
      grantId: "7abaaf21-256c-4a4c-8bd9-5f16f7ec1938",
      installSourceIdentity: "fixture-install",
      approvedScopeHash: SHA,
      canonicalPath: String.raw`D:\sources\approved`,
      volumeIdentity: "fixture-volume",
      directoryIdentity: "b".repeat(48),
      ancestorIdentities: ["c".repeat(48)],
      approvedAt: "2026-12-17T00:00:00.000Z",
    };
    try {
      setFixtureOwner(root);
      process.env.AVE_HOME = home;
      await initializeAveHomeFixture(home);
      writePermissionSettingsFixture(home, JSON.stringify({ permissions: { pluginDirectoryReadGrants: [grant] } }));
      expect(directoryReadGrantStore.readPluginDirectoryReadGrants()).toEqual([grant]);

      const readGrants = vi.spyOn(directoryReadGrantStore, "readPluginDirectoryReadGrants").mockImplementation(() => {
        throw new Error("Unexpected directory read grant store access");
      });
      try {
        factory.recordOnly = true;
        setProcessPlatform("win32");
        const routed = await routing().importPluginFactoryForLifecycle(
          PLUGIN_ID,
          { kind: "entry", resolvedEntryPath: join(home, "plugin.mjs") },
          ENTRY_MANIFEST,
          undefined,
        );
        expect(routed.arm).toBe("child");
        expect(factory.specs).toHaveLength(1);
        const approvedRoots = factory.specs[0]?.captureDirectoryReadGrants?.().grants.map(record => record.canonicalPath);
        expect(approvedRoots ?? []).toEqual([]);
        expect(readGrants).not.toHaveBeenCalled();
      } finally {
        readGrants.mockRestore();
      }
    } finally {
      setProcessPlatform(hostPlatform);
      _resetAveHomePrivacyForTest();
      if (previousHome === undefined) delete process.env.AVE_HOME;
      else process.env.AVE_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(PLATFORMS.flatMap((platform) => [true, false].map((sandboxOn) => [platform, sandboxOn] as const)))(
    "on %s with the sandbox on=%s, for every source kind, rung, install source and the origin-less entry",
    async (platform, sandboxOn) => {
      setProcessPlatform(platform);
      sandbox.active = sandboxOn;
      // An unimportable path proves routing never imports plugin code in main.
      const entryPath = join(tmpdir(), "no-such-plugin-entry.mjs");
      expect(EVERY_ROW).toHaveLength(INSTALL_SOURCES.length * (1 + SOURCE_KINDS.length * RUNGS.length));
      for (const row of EVERY_ROW) {
        factory.specs.length = 0;
        const routed = await routing().importPluginFactoryForLifecycle(
          PLUGIN_ID,
          { kind: "entry", resolvedEntryPath: entryPath },
          ENTRY_MANIFEST,
          evidenceFor(row),
        );
        expect(routed.arm, label(row)).toBe("child");
        expect(factory.specs, label(row)).toHaveLength(1);
        expect(factory.specs[0]!.launch, label(row)).toEqual({ kind: "entry", entryPath });
        expect(factory.specs[0]!.childEntryPath, label(row)).toBe(pluginChildEntryPath());
      }
    },
  );
});

describe("(ii) an admitted process manifest routes to its process launch", () => {
  const admitted = (["darwin", "linux"] as const).flatMap((platform) =>
    (["official", "managed", "custom"] as const).flatMap((sourceKind) =>
      (["release", "archive"] as const).map((rung) => [platform, sourceKind, rung] as const)));

  it.each(admitted)("on %s, a pinned %s %s install with the sandbox on", async (platform, sourceKind, rung) => {
    setProcessPlatform(platform);
    sandbox.active = true;
    factory.recordOnly = true;
    const routed = await routing().importPluginFactoryForLifecycle(
      PLUGIN_ID,
      { kind: "process" },
      PROCESS_MANIFEST,
      evidenceFor({ installSource: "user", origin: { sourceKind, rung } }),
    );
    expect(routed.arm).toBe("child");
    expect(factory.specs).toHaveLength(1);
    expect(factory.specs[0]?.launch).toEqual({ kind: "process" });
    const generation = processGeneration();
    try {
      await routed.createPlugin({ pluginRoot: generation.root, pluginDataDir: generation.dataDir } as never);
    } finally {
      rmSync(generation.root, { recursive: true, force: true });
    }
  });
});

describe("(iii) explicit refusals, never a route", () => {
  const unpinned: RegistryRow[] = [
    { installSource: "user", origin: { sourceKind: "direct", rung: "release" } },
    { installSource: "user", origin: { sourceKind: "direct", rung: "archive" } },
    { installSource: "user", origin: { sourceKind: "custom", rung: "folder" } },
    { installSource: "user", origin: { sourceKind: "official", rung: "tree" } },
    { installSource: "local-dev", origin: { sourceKind: "custom", rung: "release" } },
    { installSource: "dev-link" },
    { installSource: "admin", origin: { sourceKind: "official", rung: "legacy" } },
    { installSource: "user" },
  ];

  it.each(PLATFORMS)("on %s, refuses an unpinned process manifest at the provenance gate before any factory exists", async (platform) => {
    setProcessPlatform(platform);
    sandbox.active = true;
    for (const row of unpinned) {
      await expect(
        routing().importPluginFactoryForLifecycle(PLUGIN_ID, { kind: "process" }, PROCESS_MANIFEST, evidenceFor(row)),
        label(row),
      ).rejects.toBeInstanceOf(ProcessEntryRequiresPinnedArtifactError);
    }
    expect(factory.specs).toHaveLength(0);
  });

  it.each([
    ["win32", true],
    ["darwin", false],
    ["linux", false],
  ] as const)("on %s with the sandbox on=%s, refuses an admitted process manifest in the factory", async (platform, sandboxOn) => {
    setProcessPlatform(platform);
    sandbox.active = sandboxOn;
    const routed = await routing().importPluginFactoryForLifecycle(
      PLUGIN_ID,
      { kind: "process" },
      PROCESS_MANIFEST,
      evidenceFor({ installSource: "user", origin: { sourceKind: "official", rung: "release" } }),
    );
    // Admission may produce a factory that still refuses at invocation before spawning.
    const generation = processGeneration();
    try {
      await expect(
        routed.createPlugin({ pluginRoot: generation.root, pluginDataDir: generation.dataDir, hostApi: {} } as never),
      ).rejects.toBeInstanceOf(ProcessEntryUnconfinedError);
    } finally {
      rmSync(generation.root, { recursive: true, force: true });
    }
    expect(factory.specs.map((spec) => spec.launch.kind)).toEqual(["process"]);
  });

  it("refuses a source that disagrees with the manifest's shape", async () => {
    await expect(
      routing().importPluginFactoryForLifecycle(PLUGIN_ID, { kind: "process" }, ENTRY_MANIFEST, undefined),
    ).rejects.toThrow(/factory source is 'process' but its manifest declares 'entry'/);
    expect(factory.specs).toHaveLength(0);
  });
});

describe("approved folder list of a Windows extension", () => {
  const WORKER = "index-worker";
  const MANIFEST: PluginManifest = { ...ENTRY_MANIFEST, capabilities: [`host:approved-directory-read:${WORKER}`] };
  const principal = { pluginId: PLUGIN_ID, workerId: WORKER, installSourceIdentity: "fixture-install", approvedScopeHash: SHA };
  const grant = {
    ...principal,
    grantId: "7abaaf21-256c-4a4c-8bd9-5f16f7ec1938",
    canonicalPath: String.raw`D:\sources\approved`,
    volumeIdentity: "fixture-volume",
    directoryIdentity: "b".repeat(48),
    ancestorIdentities: ["c".repeat(48)],
    approvedAt: "2026-12-17T00:00:00.000Z",
  };

  afterEach(() => {
    vi.restoreAllMocks();
    __resetSandboxRequestedAtBootForTest();
    __resetWindowsSandboxSubstrateForTest();
  });

  async function start(requested: boolean, holder: "available" | "missing", stored: readonly (typeof grant)[]) {
    setProcessPlatform("win32");
    setPluginWorkerConfinementRequestedAtBoot(requested);
    const mxc = holder === "available" ? { state: "available" as const } : { state: "unavailable" as const, reason: "binary-missing" as const };
    setWindowsSandboxSubstrate(windowsSubstrateFor({
      shellRequested: false, workerRequested: requested, mxc, extensionMxc: mxc, windowsBuild: "10.0.26300",
    }, holder === "available" ? "proxy-only" : "none"));
    vi.spyOn(directoryReadGrantStore, "readPluginDirectoryReadGrants").mockReturnValue([...stored]);
    const runtime = Object.assign(routing(), {
      resolvePluginDirectoryReadPrincipal: async () => ({ ...principal, assertInstallCurrent() {} }),
    });
    const { createPlugin } = await runtime.importPluginFactoryForLifecycle(
      PLUGIN_ID, { kind: "entry", resolvedEntryPath: join(tmpdir(), "no-such-plugin-entry.mjs") }, MANIFEST, undefined,
    );
    const directoryReadGrants = factory.specs[0]?.captureDirectoryReadGrants?.();
    const table = createBoundHostApiDispatchTable(createValidationHost().api, {
      read: [], write: [], ...(directoryReadGrants ? { directoryReadGrants } : {}),
    });
    const approved = await table.listApprovedDirectoryReads.invoke(
      { path: "listApprovedDirectoryReads", args: [], signal: new AbortController().signal }, {} as never,
    );
    return { approved, createPlugin };
  }

  it.each([[[]], [[grant]]])("sets no limit while confinement is off, whatever is stored", async stored => {
    expect((await start(false, "available", stored)).approved).toBeNull();
  });

  it("names exactly the approved folder of a confined extension", async () => {
    expect((await start(true, "available", [grant])).approved).toEqual([grant.canonicalPath]);
    expect(factory.specs[0]?.prepareMxcChild).toBeDefined();
  });

  it("names no folder for a confined extension without an approval", async () => {
    expect((await start(true, "available", [])).approved).toEqual([]);
  });

  it.each([
    { stored: [], refusal: "extension-start-consent-required" },
    { stored: [grant], refusal: "plugin-read-root-unverified" },
  ])("keeps the limit and refuses the start when the requested holder is missing: $refusal", async ({ stored, refusal }) => {
    const root = mkdtempSync(join(tmpdir(), "routing-holder-"));
    try {
      setFixtureOwner(root);
      vi.stubEnv("AVE_HOME", join(root, "home"));
      setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: join(root, "home"), sid: "S-1-5-21-1000" });
      const { approved, createPlugin } = await start(true, "missing", stored);
      expect(approved).toEqual(stored.map(({ canonicalPath }) => canonicalPath));
      await expect(createPlugin({ pluginRoot: root, pluginDataDir: root } as never)).rejects.toThrow(refusal);
    } finally {
      vi.unstubAllEnvs();
      _resetAveHomePrivacyForTest();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
