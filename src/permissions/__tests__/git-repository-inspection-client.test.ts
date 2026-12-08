import { copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setEnvironmentData, Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_ANCESTOR_STATS_KEY } from "../../__tests__/support/fixture-ancestor-stat-snapshot.js";
import { admittedGitFixtureEntries } from "../../__tests__/support/admitted-git-fixture-entries.js";
import { stabilizeFixtureAncestorStats } from "../../__tests__/support/fixture-ancestor-stats.js";
import { buildMainBoundaryBundle, repositoryRoot } from "../../plugins/isolation/__tests__/child-entry-bundle.js";
import { configureHostResources, type HostResources } from "../../main/host-resources.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { inspectGitRepository } from "../rules/git-repository-inputs.js";

const paths = vi.hoisted(() => ({ mainDir: "" }));
vi.mock("../../main/main-paths.js", () => ({ get mainDir() { return paths.mainDir; } }));
vi.mock("node:fs", { spy: true });

type Client = typeof import("../rules/git-repository-inspection-client.js");
const WORKER_SOURCE = "src/permissions/rules/git-repository-inspection-worker-main.ts";
const FIXTURE_WORKER_SOURCE = fileURLToPath(new URL("../../__tests__/support/git-inspection-fixture-worker.ts", import.meta.url));
const ORDINARY_CONFIG = "[core]\n\trepositoryformatversion = 0\n\tbare = false\n";
/** On win32 both sides pin paths through the native helper found in these resources. */
const HOST_RESOURCES: HostResources = { resourcePath: resolve("resources"), isPackaged: false };
let builtWorkerDir: string;
let root: string;
let cwd: string;
let client: Client;

/** The shipped worker entry, bundled through the main-process build boundary. */
beforeAll(async () => {
  configureHostResources(HOST_RESOURCES);
  mkdirSync(join(repositoryRoot(), ".cache"), { recursive: true });
  builtWorkerDir = mkdtempSync(join(repositoryRoot(), ".cache", "git-inspection-worker-"));
  await buildMainBoundaryBundle({
    entryPoints: {
      "git-repository-inspection-worker": join(repositoryRoot(), WORKER_SOURCE),
      "git-inspection-fixture-worker": FIXTURE_WORKER_SOURCE,
    },
    outdir: builtWorkerDir,
    splitting: false,
  });
  copyFileSync(join(builtWorkerDir, "git-inspection-fixture-worker.mjs"), join(builtWorkerDir, "git-repository-inspection-worker.js"));
});
afterAll(() => rmSync(builtWorkerDir, { recursive: true, force: true }));

function repository(path: string): string {
  mkdirSync(join(path, ".git", "objects", "info"), { recursive: true });
  mkdirSync(join(path, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(path, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(path, ".git", "config"), ORDINARY_CONFIG);
  return path;
}

/** A stand-in worker for transport failures; `behaviour` receives each request. */
function standInWorker(behaviour: string): string {
  const directory = mkdtempSync(join(root, "stand-in-"));
  writeFileSync(join(directory, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(directory, "git-repository-inspection-worker.js"),
    `const { parentPort } = require("node:worker_threads");\nparentPort.on("message", (request) => { ${behaviour} });\n`);
  return directory;
}

async function inspectInBothThreads(path: string) {
  const expected = inspectGitRepository(path);
  const actual = await client.inspectGitRepositoryAsync(path, async ({ commonDirectory }) => admittedGitFixtureEntries(commonDirectory));
  return { actual, expected };
}

async function inspectConcurrentWorkspaces(workspaces: readonly string[]) {
  const results = new Map<string, Awaited<ReturnType<Client["inspectGitRepositoryAsync"]>>>();
  let remaining = workspaces;
  for (let attempt = 0; attempt < 25 && remaining.length > 0; attempt += 1) {
    if (attempt > 0) await new Promise((settle) => setTimeout(settle, 20));
    // Each walk checks its own evidence window. A later walk can encounter unrelated ancestor churn.
    await Promise.all(remaining.map(async (workspace) => {
      results.set(workspace, await client.inspectGitRepositoryAsync(workspace));
    }));
    expect(client.lastGitRepositoryInspectionRefusal()).toBeUndefined();
    remaining = remaining.filter((workspace) => results.get(workspace) === null);
  }
  return workspaces.map((workspace) => results.get(workspace) ?? null);
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "git-inspection-client-")));
  cwd = repository(join(root, "workspace"));
  setEnvironmentData(FIXTURE_ANCESTOR_STATS_KEY, stabilizeFixtureAncestorStats(root));
  paths.mainDir = builtWorkerDir;
  vi.resetModules();
  (await import("../../main/host-resources.js")).configureHostResources(HOST_RESOURCES);
  client = await import("../rules/git-repository-inspection-client.js");
});
afterEach(() => {
  vi.useRealTimers();
  client.disposeGitRepositoryInspectionWorker();
  setEnvironmentData(FIXTURE_ANCESTOR_STATS_KEY, undefined);
  vi.mocked(lstatSync).mockRestore();
  rmSync(root, { recursive: true, force: true });
});

describe("repository inspection worker", () => {
  const PARITY_CASES: readonly [string, () => void][] = [
    ["ordinary metadata", () => {}],
    ["loose refs and packed refs", () => {
      for (let index = 0; index < 40; index += 1) writeFileSync(join(cwd, ".git", "refs", "heads", `branch-${index}`), `${"a".repeat(40)}\n`);
      writeFileSync(join(cwd, ".git", "packed-refs"), `# pack-refs with: peeled\n${"b".repeat(40)} refs/tags/v1\n`);
    }],
    ["unsupported configuration", () => writeFileSync(join(cwd, ".git", "config"), "[include]\n\tpath = /outside\n")],
    ["metadata pointer file", () => { rmSync(join(cwd, ".git"), { recursive: true }); writeFileSync(join(cwd, ".git"), `gitdir: ${root}\n`); }],
    ["object alternates", () => writeFileSync(join(cwd, ".git", "objects", "info", "alternates"), root)],
    ["hard-linked metadata", () => linkSync(join(cwd, ".git", "HEAD"), join(root, "head-alias"))],
    ["symbolic ref link", () => { mkdirSync(join(root, "outside")); symlinkSync(join(root, "outside"), join(cwd, ".git", "refs", "heads", "linked"), "junction"); }],
    ["missing metadata", () => rmSync(join(cwd, ".git"), { recursive: true })],
    ["nested repository data", () => { mkdirSync(join(cwd, ".git", "modules", "nested"), { recursive: true }); writeFileSync(join(cwd, ".git", "modules", "nested", "config"), ORDINARY_CONFIG); }],
  ];

  const EVIDENCE_CASES = new Set(["ordinary metadata", "loose refs and packed refs"]);

  it.each(PARITY_CASES)("returns the in-process inspection result: %s", async (name, arrange) => {
    arrange();
    const admitted = EVIDENCE_CASES.has(name);
    const { actual, expected } = await inspectInBothThreads(cwd);
    // Admitted repositories must yield evidence on both sides, so two refusals cannot pass as parity.
    if (admitted) {
      expect(expected).not.toBeNull();
      expect(actual).not.toBeNull();
    }
    expect(actual).toEqual(expected);
  });

  it("returns both pinned git directories for a linked checkout", async () => {
    const checkout = join(root, "linked");
    const commonDirectory = join(cwd, ".git");
    const gitDirectory = join(commonDirectory, "worktrees", "linked");
    mkdirSync(checkout);
    mkdirSync(gitDirectory, { recursive: true });
    writeFileSync(join(checkout, ".git"), `gitdir: ${gitDirectory}\n`);
    writeFileSync(join(gitDirectory, "gitdir"), `${join(checkout, ".git")}\n`);
    writeFileSync(join(gitDirectory, "commondir"), "../..\n");
    writeFileSync(join(gitDirectory, "HEAD"), "ref: refs/heads/main\n");
    const sent = vi.spyOn(Worker.prototype, "postMessage");
    const denyCommon = vi.fn(async () => undefined);
    try {
      expect(await client.inspectGitRepositoryAsync(checkout, denyCommon)).toBeNull();
      expect(denyCommon).toHaveBeenCalledExactlyOnceWith({ commonDirectory, workTree: checkout });
      expect(sent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: checkout, approvedCommon: null }));
    } finally {
      sent.mockRestore();
    }
    const { actual, expected } = await inspectInBothThreads(checkout);
    expect(expected).toMatchObject({ gitDirectory, commonDirectory, hasWorktreeAdministration: true });
    expect(actual).toEqual(expected);
  });

  it("refuses unsupported root spelling", async () => {
    for (const path of ["relative", "", "invalid\0cwd"]) expect(await client.inspectGitRepositoryAsync(path)).toBeNull();
  });

  it("correlates replies by request id when the worker answers out of order", async () => {
    // Holds every request, then answers in reverse order with a result naming the request's own cwd.
    paths.mainDir = standInWorker(`globalThis.held ??= []; globalThis.held.push(request);
      if (globalThis.held.length === 6) for (const held of globalThis.held.reverse()) parentPort.postMessage({ id: held.id,
        result: { gitDirectory: held.cwd + "/.git", workTree: held.cwd, referenceBackend: "files", stateFingerprint: "fingerprint:" + held.cwd } });`);
    const requested = Array.from({ length: 6 }, (_, index) => `/request-${index}`);
    const results = await Promise.all(requested.map((path) => client.inspectGitRepositoryAsync(path)));
    expect(results.map((result) => result?.stateFingerprint)).toEqual(requested.map((path) => `fingerprint:${path}`));
    expect(client.lastGitRepositoryInspectionRefusal()).toBeUndefined();
  });

  it("answers concurrent inspections of real repositories on one resident worker", async () => {
    const workspaces = Array.from({ length: 6 }, (_, index) => repository(join(root, `workspace-${index}`)));
    for (const [index, workspace] of workspaces.entries()) writeFileSync(join(workspace, ".git", "refs", "heads", `only-${index}`), `${"c".repeat(40)}\n`);
    const results = await inspectConcurrentWorkspaces(workspaces);
    // Each reply names the work tree it inspected, so a crossed reply cannot go unnoticed.
    expect(results.map((result) => result?.workTree)).toEqual(workspaces);
    expect(new Set(results.map((result) => result?.stateFingerprint)).size).toBe(workspaces.length);
  });

  it("retains the five successful inspections when the first reply has no evidence", async () => {
    // The first workspace recovers. A second walk of workspace-1 would lose its valid reply.
    paths.mainDir = standInWorker(`
      globalThis.seen ??= new Set();
      const firstVisit = !globalThis.seen.has(request.cwd);
      globalThis.seen.add(request.cwd);
      const hasEvidence = request.cwd !== (firstVisit ? "/workspace-0" : "/workspace-1");
      const result = hasEvidence ? {
        gitDirectory: request.cwd + "/.git", workTree: request.cwd,
        referenceBackend: "files", stateFingerprint: "fingerprint:" + request.cwd,
      } : null;
      parentPort.postMessage({ id: request.id, result });
    `);
    const workspaces = Array.from({ length: 6 }, (_, index) => `/workspace-${index}`);
    const sent = vi.spyOn(Worker.prototype, "postMessage");
    try {
      const results = await inspectConcurrentWorkspaces(workspaces);
      expect(results.map((result) => result?.workTree)).toEqual(workspaces);
      expect(sent.mock.calls.map(([request]) => request.cwd)).toEqual([...workspaces, workspaces[0]]);
    } finally {
      sent.mockRestore();
    }
  });

  it("yields the main thread while the worker inspects", async () => {
    // The worker blocks its own thread for 200 ms, as a slow inspection would. A fast real
    // inspection can answer before an immediate runs, so timing a
    // real reply would race; a blocked worker proves the main thread keeps turning.
    paths.mainDir = standInWorker(
      "const until = Date.now() + 200; while (Date.now() < until) {} parentPort.postMessage({ id: request.id, result: null });");
    let turns = 0;
    const ticker = setInterval(() => { turns += 1; }, 10);
    const inspection = client.inspectGitRepositoryAsync("blocked");
    expect(turns).toBe(0);
    expect(await inspection).toBeNull();
    clearInterval(ticker);
    expect(turns).toBeGreaterThan(5);
  });

  it("refuses a request whose reply misses the named deadline and replaces the worker", async () => {
    paths.mainDir = standInWorker(`if (request.cwd !== "hold") parentPort.postMessage({ id: request.id, result: null });`);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = client.inspectGitRepositoryAsync("hold");
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.gitRepositoryInspectionMs);
    expect(await held).toBeNull();
    expect(client.lastGitRepositoryInspectionRefusal()).toBe("timeout");
    vi.useRealTimers();
    expect(await client.inspectGitRepositoryAsync("answered")).toBeNull();
    expect(client.lastGitRepositoryInspectionRefusal()).toBe("timeout");
  });

  it("refuses every request owned by a crashed worker and restarts on the next request", async () => {
    const crashing = standInWorker(`if (request.cwd === "crash") process.exit(3); parentPort.postMessage({ id: request.id, result: null });`);
    paths.mainDir = crashing;
    const owned = [client.inspectGitRepositoryAsync("crash"), client.inspectGitRepositoryAsync("second")];
    expect(await Promise.all(owned)).toEqual([null, null]);
    expect(client.lastGitRepositoryInspectionRefusal()).toBe("worker-failed");
    paths.mainDir = builtWorkerDir;
    const { actual, expected } = await inspectInBothThreads(cwd);
    expect(actual).toEqual(expected);
  });

  it.each([
    ["an unknown id", `parentPort.postMessage({ id: request.id + 1000, result: null });`],
    ["a forged result", `parentPort.postMessage({ id: request.id, result: { gitDirectory: "/x", workTree: "/x", referenceBackend: "files", stateFingerprint: "f", extra: true } });`],
    ["a non-object reply", `parentPort.postMessage("ready");`],
    ["a thrown request handler", `throw new Error("handler failed");`],
  ])("refuses %s and retires the worker", async (_name, behaviour) => {
    paths.mainDir = standInWorker(behaviour);
    expect(await client.inspectGitRepositoryAsync(cwd)).toBeNull();
    expect(["malformed-reply", "worker-failed"]).toContain(client.lastGitRepositoryInspectionRefusal());
    paths.mainDir = builtWorkerDir;
    const { actual, expected } = await inspectInBothThreads(cwd);
    expect(actual).toEqual(expected);
  });

  it("refuses to load a worker started without the host resources", async () => {
    const worker = new Worker(join(builtWorkerDir, "git-repository-inspection-worker.mjs"));
    try {
      const failure = await new Promise<unknown>((settle) => {
        worker.once("error", settle);
        worker.once("online", () => worker.postMessage({ id: 0, cwd, approvedCommon: null }));
        worker.once("message", (reply) => settle(reply));
      });
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe("host-resources-unavailable");
    } finally { await worker.terminate(); }
  });

  it("refuses a missing worker entry and does not start another worker for it", async () => {
    const { Worker } = await import("node:worker_threads");
    paths.mainDir = join(root, "no-build");
    expect(await client.inspectGitRepositoryAsync(cwd)).toBeNull();
    expect(client.lastGitRepositoryInspectionRefusal()).toBe("worker-entry-missing");
    const started = vi.spyOn(Worker.prototype, "postMessage");
    for (let attempt = 0; attempt < 3; attempt += 1) expect(await client.inspectGitRepositoryAsync(cwd)).toBeNull();
    expect(client.lastGitRepositoryInspectionRefusal()).toBe("worker-entry-missing");
    expect(started).not.toHaveBeenCalled();
    started.mockRestore();
    paths.mainDir = builtWorkerDir;
    const { actual, expected } = await inspectInBothThreads(cwd);
    expect(actual).toEqual(expected);
  });

  it("bounds the queue and refuses requests beyond it without queuing them", async () => {
    paths.mainDir = standInWorker(`globalThis.held ??= []; globalThis.held.push(request.id);`);
    const held = Array.from({ length: client.MAX_PENDING_GIT_REPOSITORY_INSPECTIONS }, (_, index) => client.inspectGitRepositoryAsync(`held-${index}`));
    expect(await client.inspectGitRepositoryAsync("overflow")).toBeNull();
    expect(client.lastGitRepositoryInspectionRefusal()).toBe("queue-full");
    client.disposeGitRepositoryInspectionWorker();
    expect(await Promise.all(held)).toEqual(held.map(() => null));
  });
});

describe("packaged repository inspection worker", () => {
  it("is a main-bundle root entry that the package footprint check requires", async () => {
    const { MAIN_ENTRY_POINTS } = await import("../../../scripts/lib/main-entry-points.mjs");
    expect(MAIN_ENTRY_POINTS["git-repository-inspection-worker"]).toBe("src/permissions/rules/git-repository-inspection-worker-main.ts");
    const budget = createRequire(import.meta.url)("../../../scripts/lib/main-bundle-budget.mjs") as {
      MAIN_BUNDLE_ROOT_FILES: readonly string[]; isSafeMainBundleManifestPath(path: string): boolean;
    };
    expect(budget.MAIN_BUNDLE_ROOT_FILES).toContain(client.GIT_REPOSITORY_INSPECTION_WORKER_FILE);
    expect(budget.isSafeMainBundleManifestPath(client.GIT_REPOSITORY_INSPECTION_WORKER_FILE)).toBe(true);
    const packaged = JSON.parse(readFileSync(join(repositoryRoot(), "package.json"), "utf8")) as { build: { files: string[] } };
    expect(packaged.build.files).toContain("dist/**/*");
  });

  it("bundles without desktop-only dependencies", () => {
    const bundle = readFileSync(join(builtWorkerDir, "git-repository-inspection-worker.mjs"), "utf8");
    expect(bundle).not.toMatch(/from\s*["']electron["']|require\(["']electron["']\)/);
  });
});
