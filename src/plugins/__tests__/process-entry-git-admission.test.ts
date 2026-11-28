// Pinned process artifacts pass provenance admission, then fail spawn without active confinement.
// The spawn refusal distinguishes admitted artifacts from provenance refusals.
import AdmZip from "adm-zip";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { cleanupAfterClosing } from "../../__tests__/support/fixture-cleanup.js";
import { _resetForTest, setIsPackaged } from "../../boot/dev-flags.js";
import {
  createFixtureRepo,
  type FixtureRepo,
  type GitHttpServer,
  removeFixtureRepo,
  startGitHttpServer,
} from "../../marketplace/__tests__/fixtures/git-http-server.js";
import { createTestGitRunner, type TestGitRunner } from "../../marketplace/__tests__/fixtures/git-runner.js";
import { sha256Hex as sha } from "../../marketplace/__tests__/fixtures/package-files.js";
import { policySource } from "../../marketplace/__tests__/fixtures/policy.js";
import { aggregateCatalog } from "../../marketplace/catalog/aggregate.js";
import type { PluginAuthority } from "../../marketplace/catalog/types.js";
import { NetworkGate } from "../../marketplace/net/network-gate.js";
import { createPinnedFetch } from "../../marketplace/net/pinned-fetch.js";
import { NO_ARTIFACT_CACHE } from "../../marketplace/resolve/artifact-cache.js";
import { planPluginInstall, runPluginLadder, type PluginInstallPlan } from "../../marketplace/resolve/plugin-ladder.js";
import { SourceRegistry } from "../../marketplace/sources/registry.js";
import { SourceSyncer } from "../../marketplace/sources/sync.js";
import { DEFAULT_MARKETPLACE_ARTIFACT_LIMITS } from "../marketplace-artifact-limits.js";
import { PluginArtifactStore } from "../plugin-artifact-store.js";
import { installReceiptPath, verifyInstallReceipt } from "../plugin-install-receipt.js";
import { ProcessEntryUnconfinedError } from "../process-entry.js";
import { readPluginRegistry } from "../registry.js";
import { createTmpDirTracker } from "../../__tests__/support/tmp-dir-teardown.js";
import {
  activateAndCommitPreparedPluginForTest,
  makeTestPluginPaths,
  makeTestPluginRuntime,
  TestPluginMarketplaceService,
} from "./test-helpers.js";
import { nodeFolders } from "../../marketplace/__tests__/fixtures/folder-fs.js";
import { gitAccess } from "../../marketplace/sources/source-tree.js";
import { UNREACHABLE_OFFICIAL } from "../../marketplace/__tests__/fixtures/official.js";

const AT = "2026-10-01T00:00:00.000Z";
const INSTALLATION = "3f1c2b8e-6a4d-4e2f-9b1a-0c5d7e8f9a0b";
const REPO_NAME = "process-market";
const RELEASE_PATH = "/acme/alpha/releases/download/v1.0.0/alpha-1.0.0.zip";

const authority: PluginAuthority = { capabilities: [], requires: { minAppVersion: "0.14.0", hostProtocol: "5" } };

function processZip(): Buffer {
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(`${JSON.stringify({
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "alpha",
    version: "1.0.0",
    description: "A process entry admitted through a pinned release.",
    extensions: { "ai.agent-connector.ave": { displayName: "Alpha", process: { command: "./bin/plugin" }, tools: [], ...authority } },
  }, null, 2)}\n`));
  zip.addFile("bin/plugin", Buffer.from("#!/bin/sh\nexit 0\n"), "", 0o755);
  return zip.toBuffer();
}

function publishRelease(repo: FixtureRepo, zip: Buffer): void {
  const described = `${JSON.stringify({
    schemaVersion: 2, kind: "plugin", name: "alpha", version: "1.0.0", minAppVersion: "0.14.0", hostProtocol: "5",
    platforms: ["darwin", "linux"],
    payload: { authority, artifact: { release: { repo: "acme/alpha", sha256: sha(zip) } } },
  })}\n`;
  repo.commit({
    "ave-package.json": described,
    "marketplace.json": `${JSON.stringify({ schemaVersion: 2, name: "acme", displayName: "Acme", packages: [{ kind: "plugin", name: "alpha", path: "plugins/alpha" }] })}\n`,
    "plugins/alpha/ave-package.json": described,
  }, "publish alpha");
}

function createAdmissionFixture(zip: Buffer) {
  let server: GitHttpServer;
  let git: TestGitRunner;
  const dirs = createTmpDirTracker();
  const fixtureWork: Promise<unknown>[] = [];
  let closing: Promise<void> | undefined;

  async function open(serverRoot: string) {
    server = await startGitHttpServer({ root: serverRoot });
    server.file(RELEASE_PATH, zip);
    git = await createTestGitRunner();
    return server;
  }

  function close() {
    closing ??= drainAndClose();
    return closing;
  }

  async function drainAndClose() {
    // A Vitest deadline ends the wait while fixture owners can still be running.
    await Promise.allSettled(fixtureWork);
    await cleanupAfterClosing([() => server?.close()], [
      () => git?.cleanup(),
      () => dirs.cleanup(),
    ]);
  }

  function run<T>(scenario: () => Promise<T>): Promise<T> {
    const work = Promise.resolve().then(scenario);
    fixtureWork.push(work);
    return work;
  }

  async function syncRelease(origin: "custom" | "direct") {
    const sourceDir = dirs.track(mkdtempSync(join(tmpdir(), "ave-process-source-")));
    const policy = policySource({});
    const gate = new NetworkGate({ policy, allowLoopback: true, transport: createPinnedFetch() });
    const marketplaces = join(sourceDir, "marketplaces");
    await mkdir(marketplaces, { recursive: true });
    const registry = await SourceRegistry.open({ root: marketplaces, policy, official: UNREACHABLE_OFFICIAL });
    await registry.add({ id: "acme", origin, url: server.url(REPO_NAME), auth: { kind: "none" } });
    const syncer = new SourceSyncer({ registry, gate, runner: git.runner, root: marketplaces, now: () => new Date(AT), retainedCommits: async () => new Set(), folders: nodeFolders() });
    expect(await syncer.sync("acme")).toMatchObject({ status: "ok" });
    const snapshot = (await syncer.readSnapshot("acme"))!;
    const [row] = aggregateCatalog([{ sourceId: "acme", sourceOrigin: origin, snapshot }], {
      appVersion: "0.14.0",
      platform: "darwin",
      canaryOptIn: false,
      installationId: INSTALLATION,
    });
    const plan = planPluginInstall(row!);
    const stage = (installDir: string, forPlan: PluginInstallPlan) => {
      const workRoot = join(installDir, "ladder-work");
      return syncer.withRepository("acme", async ({ repo: bare, remote, source }) => {
        await mkdir(workRoot, { recursive: true });
        return runPluginLadder(forPlan, {
          ...gitAccess(bare, remote, source.origin === "direct"),
          repo: bare,
          remote,
          sourceUrl: source.url,
          gate,
          catalog: { id: "acme", label: "acme", url: source.url, acknowledged: new Set() },
          sourceToken: null,
          tokenMissing: false,
          zip: new PluginArtifactStore({ installRoot: join(installDir, "ladder-store"), cacheRoot: join(installDir, "ladder-store", ".cache") }),
          limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS,
          workRoot,
          artifacts: NO_ARTIFACT_CACHE,
        });
      });
    };
    return { plan, stage };
  }

  function installer(release: Awaited<ReturnType<typeof syncRelease>>) {
    const rootDir = dirs.track(mkdtempSync(join(tmpdir(), "ave-process-admission-")));
    const pluginsDir = join(rootDir, "plugins");
    const cacheRoot = join(pluginsDir, ".cache");
    const registryPath = join(pluginsDir, "registry.json");
    const service = new TestPluginMarketplaceService(makeTestPluginPaths({ rootDir, cacheRoot }));
    const runtime = () => makeTestPluginRuntime({ rootDir, pluginsRoot: pluginsDir, registryPath }, { installReceiptCacheRoot: cacheRoot });
    const stage = (plan: PluginInstallPlan) => release.stage(rootDir, plan);
    return { plan: release.plan, stage, rootDir, pluginsDir, cacheRoot, registryPath, service, runtime };
  }

  return { open, close, syncRelease, installer, run };
}

describe("a process entry from a pinned git release (§9.7 P4)", () => {
  const zip = processZip();
  const sharedDirs = createTmpDirTracker();
  const installedFixture = createAdmissionFixture(zip);
  const refusedFixture = createAdmissionFixture(zip);
  let serverRoot: string;
  let repo: FixtureRepo | undefined;
  let priorDev: string | undefined;

  beforeAll(() => {
    setIsPackaged(false);
    priorDev = process.env.AVE_DEV;
    process.env.AVE_DEV = "1";
    serverRoot = sharedDirs.track(mkdtempSync(join(tmpdir(), "ave-process-admission-served-")));
    repo = createFixtureRepo(serverRoot, REPO_NAME);
    publishRelease(repo, zip);
  });
  afterAll(async () => {
    try {
      await cleanupAfterClosing([installedFixture.close, refusedFixture.close], [
        () => repo && removeFixtureRepo(repo),
        () => sharedDirs.cleanup(),
      ]);
    } finally {
      if (priorDev === undefined) delete process.env.AVE_DEV;
      else process.env.AVE_DEV = priorDev;
      _resetForTest();
    }
  });

  describe("installed artifact", () => {
    const fixture = installedFixture;
    let release: Awaited<ReturnType<typeof fixture.syncRelease>>;
    let server: GitHttpServer;

    beforeAll(async () => {
      await fixture.run(async () => {
        server = await fixture.open(serverRoot);
        release = await fixture.syncRelease("custom");
      });
    });

    it("installs it with a receipt at the release rung, and boot admits it through the provenance gate", async ({ onTestFinished }) => {
      const reachedActivation = deferred<string>();
      const resumeActivation = deferred<void>();
      onTestFinished(() => resumeActivation.resolve());

      const serverClose = vi.spyOn(server, "close");
      const scenario = fixture.run(async () => {
        const { plan, stage, rootDir, pluginsDir, cacheRoot, registryPath, service, runtime } = fixture.installer(release);
        await mkdir(pluginsDir, { recursive: true });
        await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [] }), "utf-8");

        const installed = await service.installGitPlugin(plan, {
          stage,
          activatePreparedArtifact: async (prepared) => {
            reachedActivation.resolve(rootDir);
            await resumeActivation.promise;
            return activateAndCommitPreparedPluginForTest(prepared);
          },
        });
        expect(installed).toMatchObject({ pluginId: "alpha", installed: true, staged: { rung: "release", artifactSha256: sha(zip) } });
        expect(await verifyInstallReceipt(cacheRoot, "alpha", join(pluginsDir, "alpha"))).toMatchObject({
          ok: true,
          receipt: { installSource: "git", artifactSha256: sha(zip), git: { rung: "release", rungs: [{ rung: "release", outcome: "used" }] } },
        });

        const booted = runtime();
        await booted.startAll();
        expect(booted.listPluginCards().find((card) => card.id === "alpha")).toMatchObject({
          loadStatus: "failed",
          installFailureKind: "process-entry-unconfined",
        });
      });
      let cleanup: Promise<void> | undefined;
      let installRoot: string | undefined;
      try {
        // Once activation is reached the ladder has returned, but install still uses the fixture.
        installRoot = await Promise.race([
          reachedActivation.promise,
          scenario.then(() => { throw new Error("Install finished before prepared activation"); }),
        ]);
        cleanup = fixture.close();
        await afterQueuedCallbacks();
        expect(serverClose).not.toHaveBeenCalled();
        expect(existsSync(installRoot)).toBe(true);
      } finally {
        resumeActivation.resolve();
        await Promise.allSettled([scenario, cleanup]);
      }
      await scenario;
      await cleanup;
      expect(serverClose).toHaveBeenCalledOnce();
      expect(existsSync(installRoot)).toBe(false);
    });
  });

  describe("refused artifacts", () => {
    const fixture = refusedFixture;
    let catalogRelease: Awaited<ReturnType<typeof fixture.syncRelease>>;
    beforeAll(async () => {
      await fixture.run(async () => {
        await fixture.open(serverRoot);
        catalogRelease = await fixture.syncRelease("custom");
      });
    });

    describe("direct source", () => {
      let directRelease: Awaited<ReturnType<typeof fixture.syncRelease>>;
      beforeAll(async () => {
        directRelease = await fixture.run(() => fixture.syncRelease("direct"));
      });
      it("refuses a source that serves its own descriptor with the same pinned release", () => fixture.run(async () => {
        const { plan, stage, pluginsDir, cacheRoot, registryPath, service, runtime } = fixture.installer(directRelease);
        expect(plan).toMatchObject({ sourceOrigin: "direct", packagePath: "", versionCommit: catalogRelease.plan.versionCommit });
        await mkdir(pluginsDir, { recursive: true });
        await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [] }), "utf-8");
        const live = runtime();
        await expect(service.installGitPlugin(plan, {
          stage,
          activatePreparedArtifact: (prepared) => live.activatePreparedArtifact(prepared),
        })).rejects.toMatchObject({ code: "process-entry-requires-pinned-artifact" });
        expect((await readPluginRegistry(registryPath)).plugins).toEqual([]);
        expect(existsSync(installReceiptPath(cacheRoot, "alpha"))).toBe(false);
        expect(existsSync(join(pluginsDir, "alpha", "plugin.json"))).toBe(false);
      }));
    });
    it("reaches the factory through the runtime's own prepared activation, and is refused only for confinement", () => fixture.run(async () => {
      const { plan, stage, pluginsDir, cacheRoot, registryPath, service, runtime } = fixture.installer(catalogRelease);
      await mkdir(pluginsDir, { recursive: true });
      await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [] }), "utf-8");
      const live = runtime();
      await expect(service.installGitPlugin(plan, {
        stage,
        activatePreparedArtifact: (prepared) => live.activatePreparedArtifact(prepared),
      })).rejects.toBeInstanceOf(ProcessEntryUnconfinedError);
      // A pre-commit refusal leaves no registry, receipt or payload; runtime directories are separate.
      expect((await readPluginRegistry(registryPath)).plugins).toEqual([]);
      expect(existsSync(installReceiptPath(cacheRoot, "alpha"))).toBe(false);
      expect(existsSync(join(pluginsDir, "alpha", "plugin.json"))).toBe(false);
      expect(existsSync(join(pluginsDir, "alpha", "bin"))).toBe(false);
    }));
  });
});
