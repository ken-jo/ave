// Pinned process artifacts pass provenance admission, then fail spawn without active confinement.
// The spawn refusal distinguishes admitted artifacts from provenance refusals.
import { PluginMarketplaceService } from "../marketplace.js";
import AdmZip from "adm-zip";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { afterAll, afterEach, aroundAll, beforeAll, describe, expect, it, vi } from "vitest";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { cleanupAfterClosing } from "../../__tests__/support/fixture-cleanup.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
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
import { installReceiptPath, readInstallReceiptText, verifyInstallReceipt, verifyInstallReceiptRaw } from "../plugin-install-receipt.js";
import { ProcessEntryUnconfinedError } from "../process-entry.js";
import { readPluginRegistry } from "../registry.js";
import { createTmpDirTracker } from "../../__tests__/support/tmp-dir-teardown.js";
import {
  activateAndCommitPreparedPluginForTest,
  makeTestPluginPaths,
  makeTestPluginRuntime,
} from "./test-helpers.js";
import { nodeFolders } from "../../marketplace/__tests__/fixtures/folder-fs.js";
import { gitAccess } from "../../marketplace/sources/source-tree.js";
import { UNREACHABLE_OFFICIAL } from "../../marketplace/__tests__/fixtures/official.js";

withSourceHostResources();

interface PhaseTrace {
  id: number;
  fixture: string;
  name: string;
  startedAt: string;
  endedAt?: string;
}

interface GitChildTrace {
  id: number;
  fixture: string;
  phaseId?: number;
  argv: string[];
  cwd: string;
  startedAt: string;
  pid?: number;
  exitedAt?: string;
  closedAt?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  durationMs?: number;
  error?: string;
}

const phaseContext = new AsyncLocalStorage<PhaseTrace>();
const phases: PhaseTrace[] = [];
const gitChildren: GitChildTrace[] = [];
const clientRepos = new Set<string>();
const busyRemovals: { path: string; observedAt: string; active: ReturnType<typeof activeWork> }[] = [];

function activeWork() {
  return {
    openPhases: phases.filter((phase) => !phase.endedAt).map(({ id }) => id),
    liveGitChildren: gitChildren.filter((child) => !child.exitedAt && !child.closedAt).map(({ id }) => id),
    gitChildrenAwaitingClose: gitChildren.filter((child) => child.exitedAt && !child.closedAt).map(({ id }) => id),
  };
}

async function tracePhase<T>(fixture: string, name: string, operation: () => T | Promise<T>): Promise<T> {
  const phase: PhaseTrace = { id: phases.length + 1, fixture, name, startedAt: new Date().toISOString() };
  phases.push(phase);
  try {
    return await phaseContext.run(phase, operation);
  } finally {
    phase.endedAt = new Date().toISOString();
  }
}

function startGitTrace(file: string, args: unknown, options: unknown) {
  const context = phaseContext.getStore();
  if (!context || !/^git(?:\.exe)?$/iu.test(basename(file))) return;
  // HTTP request callbacks inherit the server's setup context. Attribute backend
  // children to the operation using that server when the request arrives.
  const phase = context.name === "fixture-open" && context.endedAt
    ? phases.findLast((candidate) => candidate.fixture === context.fixture && !candidate.endedAt)
    : context;
  const cwd = (options as { cwd?: string | URL } | undefined)?.cwd;
  const entry: GitChildTrace = {
    id: gitChildren.length + 1,
    fixture: context.fixture,
    phaseId: phase?.id,
    argv: [file, ...(Array.isArray(args) ? args : [])],
    cwd: cwd?.toString() ?? process.cwd(),
    startedAt: new Date().toISOString(),
  };
  gitChildren.push(entry);
  return entry;
}

function traceGitLaunch<T extends typeof import("node:child_process").spawn | typeof import("node:child_process").execFile | typeof import("node:child_process").execFileSync>(
  launch: T,
  synchronous = false,
): T {
  return new Proxy(launch, {
    apply(target, receiver, args) {
      const entry = startGitTrace(args[0], args[1], args[2]);
      if (!entry) return Reflect.apply(target, receiver, args);
      const started = performance.now();
      const exited = (code: number | null, signal?: NodeJS.Signals | null) => {
        entry.exitCode = code;
        entry.signal = signal;
        entry.exitedAt = new Date().toISOString();
        entry.durationMs = performance.now() - started;
      };
      try {
        const result = Reflect.apply(target, receiver, args);
        if (synchronous) {
          exited(0);
          entry.closedAt = entry.exitedAt;
        } else {
          const child: ChildProcess = result;
          entry.pid = child.pid;
          child.once("exit", exited);
          child.once("close", (code, signal) => {
            if (!entry.exitedAt) exited(code, signal);
            entry.closedAt = new Date().toISOString();
          });
        }
        return result;
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { status?: number; signal?: NodeJS.Signals };
        entry.error = failure.message;
        exited(failure.status ?? null, failure.signal);
        entry.closedAt = entry.exitedAt;
        throw error;
      }
    },
  });
}

vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: traceGitLaunch(actual.spawn),
    execFile: traceGitLaunch(actual.execFile),
    execFileSync: traceGitLaunch(actual.execFileSync, true),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const rm: typeof actual.rm = async (path, options) => {
    try {
      await actual.rm(path, options);
    } catch (error) {
      const { code, path: failedPath } = error as NodeJS.ErrnoException;
      if (code === "EBUSY" && failedPath && [...clientRepos].some((repo) => {
        const fromRepo = relative(repo, failedPath);
        return !isAbsolute(fromRepo) && !fromRepo.startsWith("..");
      })) {
        busyRemovals.push({ path: failedPath, observedAt: new Date().toISOString(), active: activeWork() });
      }
      throw error;
    }
  };
  return { ...actual, rm };
});

type AdmissionSuite = Parameters<Parameters<typeof aroundAll>[0]>[2];

function failedHooks(suite: AdmissionSuite): { suite: string; errors: string[] }[] {
  return [
    ...(suite.result?.errors?.length
      ? [{ suite: suite.name, errors: suite.result.errors.map(({ message }) => message) }]
      : []),
    ...suite.tasks.flatMap((task) => task.type === "suite" ? failedHooks(task) : []),
  ];
}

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

function createAdmissionFixture(name: string, zip: Buffer) {
  const phase = <T>(label: string, operation: () => T | Promise<T>) => tracePhase(name, label, operation);
  let server: GitHttpServer;
  let git: TestGitRunner;
  const dirs = createTmpDirTracker();
  const fixtureWork: Promise<unknown>[] = [];
  let closing: Promise<void> | undefined;

  function open(serverRoot: string) {
    return phase("fixture-open", async () => {
      server = await startGitHttpServer({ root: serverRoot });
      server.file(RELEASE_PATH, zip);
      git = await createTestGitRunner();
      return server;
    });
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
    clientRepos.add(join(marketplaces, "acme", "repo.git"));
    await mkdir(marketplaces, { recursive: true });
    const registry = await SourceRegistry.open({ root: marketplaces, policy, official: UNREACHABLE_OFFICIAL });
    await registry.add({ id: "acme", origin, url: server.url(REPO_NAME), auth: { kind: "none" } });
    const syncer = new SourceSyncer({ registry, gate, runner: git.runner, root: marketplaces, now: () => new Date(AT), contentInventoryEstablished: () => false, retainedCommits: async () => new Set(), folders: nodeFolders() });
    await phase(`client-sync:${origin}`, async () => {
      expect(await syncer.sync("acme")).toMatchObject({ status: "ok" });
    });
    const snapshot = (await phase(`catalog-readback:${origin}`, () => syncer.readSnapshot("acme")))!;
    const [row] = aggregateCatalog([{ sourceId: "acme", sourceOrigin: origin, snapshot }], {
      appVersion: "0.14.0",
      platform: "darwin",
      canaryOptIn: false,
      installationId: INSTALLATION,
    });
    const plan = planPluginInstall(row!);
    const stage = (installDir: string, forPlan: PluginInstallPlan) => {
      const workRoot = join(installDir, "ladder-work");
      return phase("descriptor-reads-and-staging", () => syncer.withRepository("acme", async ({ repo: bare, remote, source }) => {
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
      }));
    };
    return { plan, stage };
  }

  function installer(release: Awaited<ReturnType<typeof syncRelease>>) {
    const rootDir = dirs.track(mkdtempSync(join(tmpdir(), "ave-process-admission-")));
    const pluginsDir = join(rootDir, "plugins");
    const cacheRoot = join(pluginsDir, ".cache");
    const registryPath = join(pluginsDir, "registry.json");
    const service = new PluginMarketplaceService(makeTestPluginPaths({ rootDir, cacheRoot }));
    const runtime = () => makeTestPluginRuntime({ rootDir, pluginsRoot: pluginsDir, registryPath }, { installReceiptCacheRoot: cacheRoot });
    const stage = (plan: PluginInstallPlan) => release.stage(rootDir, plan);
    return { plan: release.plan, stage, rootDir, pluginsDir, cacheRoot, registryPath, service, runtime };
  }

  return { open, close, syncRelease, installer, run, phase };
}

describe("a process entry from a pinned git release (§9.7 P4)", () => {
  const zip = processZip();
  const sharedDirs = createTmpDirTracker();
  const installedFixture = createAdmissionFixture("installed", zip);
  const refusedFixture = createAdmissionFixture("refused", zip);
  let serverRoot: string;
  let repo: FixtureRepo | undefined;
  let priorDev: string | undefined;

  const caseFailures: { name: string; errors: string[]; observedAt: string; active: ReturnType<typeof activeWork> }[] = [];

  afterEach(({ task }) => {
    if (task.result?.state !== "fail") return;
    caseFailures.push({
      name: task.name,
      errors: task.result.errors?.map(({ message }) => message) ?? [],
      observedAt: new Date().toISOString(),
      active: activeWork(),
    });
  });

  // biome-ignore lint/correctness/noEmptyPattern: the test runner requires a destructured second parameter to pass suite metadata.
  aroundAll(async (runSuite, {}, suite) => {
    await runSuite();
    const hookFailures = failedHooks(suite);
    if (caseFailures.length || hookFailures.length) {
      // The test runner can finish forwarding suite console output before this hook returns.
      process.stderr.write(`[git-admission-trace] ${JSON.stringify({
        caseFailures, hookFailures, phases, gitChildren, busyRemovals, active: activeWork(),
      })}\n`);
    }
  });

  beforeAll(() => tracePhase("shared", "publication", () => {
    setIsPackaged(false);
    priorDev = process.env.AVE_DEV;
    process.env.AVE_DEV = "1";
    serverRoot = sharedDirs.track(mkdtempSync(join(tmpdir(), "ave-process-admission-served-")));
    repo = createFixtureRepo(serverRoot, REPO_NAME);
    publishRelease(repo, zip);
  }));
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

        const installed = await fixture.phase("install", () => service.installGitPlugin(plan, {
          stage,
          activatePreparedArtifact: async (prepared) => {
            reachedActivation.resolve(rootDir);
            await resumeActivation.promise;
            return activateAndCommitPreparedPluginForTest(prepared);
          },
        }));
        expect(installed).toMatchObject({ pluginId: "alpha", installed: true, staged: { rung: "release", artifactSha256: sha(zip) } });
        expect(await fixture.phase("receipt-readback", () => verifyInstallReceipt(cacheRoot, "alpha", join(pluginsDir, "alpha")))).toMatchObject({
          ok: true,
          receipt: { installSource: "git", artifactSha256: sha(zip), git: { rung: "release", rungs: [{ rung: "release", outcome: "used" }] } },
        });
        const receiptText = await readInstallReceiptText(cacheRoot, "alpha");
        await expect(verifyInstallReceiptRaw(receiptText, "alpha", join(pluginsDir, "alpha"), {
          sourceBinding: "a".repeat(64), artifactSha256: sha(zip),
        })).resolves.toEqual({ ok: false, reason: "local generation requires a local capture receipt" });

        const booted = runtime();
        await fixture.phase("boot", () => booted.startAll());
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
        await expect(fixture.phase("install", () => service.installGitPlugin(plan, {
          stage,
          activatePreparedArtifact: (prepared) => live.activatePreparedArtifact(prepared),
        }))).rejects.toMatchObject({ code: "process-entry-requires-pinned-artifact" });
        expect((await fixture.phase("registry-readback", () => readPluginRegistry(registryPath))).plugins).toEqual([]);
        expect(existsSync(installReceiptPath(cacheRoot, "alpha"))).toBe(false);
        expect(existsSync(join(pluginsDir, "alpha", "plugin.json"))).toBe(false);
      }));
    });
    it("reaches the factory through the runtime's own prepared activation, and is refused only for confinement", () => fixture.run(async () => {
      const { plan, stage, pluginsDir, cacheRoot, registryPath, service, runtime } = fixture.installer(catalogRelease);
      await mkdir(pluginsDir, { recursive: true });
      await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [] }), "utf-8");
      const live = runtime();
      await expect(fixture.phase("install", () => service.installGitPlugin(plan, {
        stage,
        activatePreparedArtifact: (prepared) => live.activatePreparedArtifact(prepared),
      }))).rejects.toBeInstanceOf(ProcessEntryUnconfinedError);
      // A pre-commit refusal leaves no registry, receipt or payload; runtime directories are separate.
      expect((await fixture.phase("registry-readback", () => readPluginRegistry(registryPath))).plugins).toEqual([]);
      expect(existsSync(installReceiptPath(cacheRoot, "alpha"))).toBe(false);
      expect(existsSync(join(pluginsDir, "alpha", "plugin.json"))).toBe(false);
      expect(existsSync(join(pluginsDir, "alpha", "bin"))).toBe(false);
    }));
  });
});
