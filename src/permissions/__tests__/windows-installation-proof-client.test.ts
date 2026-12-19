import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
import { buildMainBoundaryBundle, repositoryRoot } from "../../plugins/isolation/__tests__/child-entry-bundle.js";
import type { HostResources } from "../../main/host-resources.js";

const paths = vi.hoisted(() => ({ mainDir: "" }));
vi.mock("../../main/main-paths.js", () => ({ get mainDir() { return paths.mainDir; } }));

type Client = typeof import("../rules/windows-installation-proof-client.js");
const WORKER_SOURCE = "src/permissions/rules/windows-installation-proof-worker-main.ts";
const HOST_RESOURCES: HostResources = { resourcePath: resolve("resources"), isPackaged: false };
let builtWorkerDir: string;
let root: string;
let installation: { executable: string; roots: string[] };
let client: Client;
const permissionEvents = trackPermissionEvents();

beforeAll(async () => {
  mkdirSync(join(repositoryRoot(), ".cache"), { recursive: true });
  builtWorkerDir = mkdtempSync(join(repositoryRoot(), ".cache", "windows-installation-proof-"));
  await buildMainBoundaryBundle({
    entryPoints: { "windows-installation-proof-worker": join(repositoryRoot(), WORKER_SOURCE) },
    outdir: builtWorkerDir,
    splitting: false,
  });
  writeFileSync(join(builtWorkerDir, "windows-installation-proof-worker.js"), 'import "./windows-installation-proof-worker.mjs";\n');
});
afterAll(() => rmSync(builtWorkerDir, { recursive: true, force: true }));

/** A stand-in worker; `behaviour` receives each request and may reply through `parentPort`. */
function standInWorker(behaviour: string): string {
  const directory = mkdtempSync(join(root, "stand-in-"));
  writeFileSync(join(directory, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(directory, "windows-installation-proof-worker.js"),
    `const { parentPort } = require("node:worker_threads");\nparentPort.on("message", (request) => { ${behaviour} });\n`);
  return directory;
}

const READY = `if (request.validationOf === undefined) globalThis.count = (globalThis.count ?? 0) + 1;
  parentPort.postMessage({ id: request.id, identity: "volume:file-" + globalThis.count, elapsedMs: 7 });`;

async function settled(): Promise<void> {
  await vi.waitFor(() => expect(client.windowsInstallationProofState(installation)?.state).not.toBe("pending"), { timeout: 20_000 });
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "windows-installation-proof-")));
  const install = join(root, "Git", "ucrt64");
  mkdirSync(join(install, "bin"), { recursive: true });
  writeFileSync(join(install, "bin", "git.exe"), "fixture image");
  installation = { executable: join(install, "bin", "git.exe"), roots: [install] };
  vi.resetModules();
  (await import("../../main/host-resources.js")).configureHostResources(HOST_RESOURCES);
  client = await import("../rules/windows-installation-proof-client.js");
});
afterEach(() => {
  client.disposeWindowsInstallationProofs();
  rmSync(root, { recursive: true, force: true });
});

describe("Windows installation proof", () => {
  it("has no proof while the walk is pending and the proven image once it reports", async () => {
    paths.mainDir = standInWorker(READY);
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    expect(client.windowsInstallationProofState(installation)?.state).toBe("pending");
    await settled();
    const proven = await client.provenWindowsInstallation([installation]);
    expect(proven).toEqual({ executable: installation.executable, assertStillValid: expect.any(Function), stillCurrent: expect.any(Function),
      revalidate: expect.any(Function), proof: expect.stringMatching(/#volume:file-1$/u), identity: "volume:file-1" });
    expect(proven?.stillCurrent()).toBe(true);
    expect(client.windowsInstallationProofState(installation)).toEqual({ state: "ready", elapsedMs: 7 });
    // A settled proof's evidence is revalidated without another DACL walk.
    expect((await client.provenWindowsInstallation([installation]))?.proof).toBe(proven?.proof);
  });

  it("starts a new proof, and asks meanwhile, when the image or its tree changes", async () => {
    paths.mainDir = standInWorker(READY);
    await client.provenWindowsInstallation([installation]);
    await settled();
    const first = await client.provenWindowsInstallation([installation]);
    expect(first).not.toBeNull();
    rmSync(installation.executable);
    writeFileSync(installation.executable, "replaced image");
    // A plan issued from the old proof stops at its next use, before any new proof settles.
    expect(first?.stillCurrent()).toBe(false);
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    await settled();
    const second = await client.provenWindowsInstallation([installation]);
    expect(second?.proof).toMatch(/#volume:file-2$/u);
    expect(second?.proof).not.toBe(first?.proof);
    expect(second?.stillCurrent()).toBe(true);
    writeFileSync(join(installation.roots[0] ?? "", "planted.dll"), "new root entry");
    expect(second?.stillCurrent()).toBe(false);
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
  });

  it("revokes the proof when an existing dependency changes below the sampled paths", async () => {
    const dependencyDir = join(dirname(dirname(installation.executable)), "lib");
    mkdirSync(dependencyDir);
    const dependency = join(dependencyDir, "dependency.dll");
    writeFileSync(dependency, "original");
    paths.mainDir = standInWorker(`
      const { lstatSync } = require("node:fs");
      const stamp = lstatSync(${JSON.stringify(dependency)}, { bigint: true }).ctimeNs;
      const identity = request.validationOf === undefined
        ? (globalThis.stamp = stamp, "volume:file-" + (globalThis.count = (globalThis.count ?? 0) + 1))
        : stamp === globalThis.stamp ? "volume:file-" + globalThis.count : null;
      parentPort.postMessage({ id: request.id, identity, elapsedMs: 7 });
    `);
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    await settled();
    const first = await client.provenWindowsInstallation([installation]);
    expect(first?.stillCurrent()).toBe(true);
    writeFileSync(dependency, "changed");
    expect(await first?.revalidate()).toBe(false);
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    expect(first?.stillCurrent()).toBe(false);
    await settled();
    // The changed snapshot's verdict is never handed out; only the new walk's identity is.
    expect(await client.provenWindowsInstallation([installation])).toMatchObject({ proof: expect.stringMatching(/#volume:file-2$/u), identity: "volume:file-2" });
  });

  it("keeps a refusal for the same installation and proves nothing for a missing image", async () => {
    paths.mainDir = standInWorker(`globalThis.count = (globalThis.count ?? 0) + 1;
      parentPort.postMessage({ id: request.id, identity: null, elapsedMs: 3 + globalThis.count });`);
    await client.provenWindowsInstallation([installation]);
    await settled();
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    expect(client.windowsInstallationProofState(installation)).toEqual({ state: "refused", elapsedMs: 4 });
    expect(await client.provenWindowsInstallation([{ executable: join(root, "absent.exe"), roots: [root] }])).toBeNull();
    expect(client.windowsInstallationProofState({ executable: join(root, "absent.exe"), roots: [root] })).toBeUndefined();
  });

  it.each([
    ["malformed-reply", `parentPort.postMessage({ id: request.id, identity: 7, elapsedMs: 1 });`],
    ["malformed-reply", `parentPort.postMessage({ id: request.id, identity: "x", elapsedMs: 1, extra: true });`],
    ["worker-failed", `throw new Error("walk failed");`],
    ["worker-failed", `process.exit(3);`],
  ] as const)("caches no verdict after a transport failure (%s)", async (reason, behaviour) => {
    paths.mainDir = standInWorker(behaviour);
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    await vi.waitFor(() => expect(client.windowsInstallationProofState(installation)).toBeUndefined());
    expect(client.lastWindowsInstallationProofRefusal()).toBe(reason);
    const events = permissionEvents().filter(event => event.event === "windows_installation_proof");
    expect(events).toEqual([
      expect.objectContaining({ phase: "start", proofRequestId: expect.any(Number) }),
      expect.objectContaining({ phase: "failure", proofRequestId: events[0]?.proofRequestId, reasonCode: reason }),
    ]);
    paths.mainDir = standInWorker(READY);
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    await settled();
    expect(await client.provenWindowsInstallation([installation])).not.toBeNull();
  });

  it("refuses when the worker entry is missing", async () => {
    paths.mainDir = join(root, "no-build");
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    await vi.waitFor(() => expect(client.lastWindowsInstallationProofRefusal()).toBe("worker-entry-missing"));
    expect(client.windowsInstallationProofState(installation)).toBeUndefined();
  });

  const walks = () => permissionEvents().filter(event => event.event === "windows_installation_proof" && event.phase === "start"
    && event.validationOf === undefined).length;

  it("forgets a cancelled scope's pending proof without a refusal and stops its worker, while the shared scope proves on", async () => {
    paths.mainDir = standInWorker(`setTimeout(() => { ${READY} }, request.validationOf === undefined && !globalThis.slow ? (globalThis.slow = 300) : 0);`);
    const scope = client.createWindowsInstallationProofScope();
    expect(await client.provenWindowsInstallation([installation], scope)).toBeNull();
    expect(client.windowsInstallationProofState(installation, scope)?.state).toBe("pending");
    client.cancelWindowsInstallationProofs(scope);
    expect(client.windowsInstallationProofState(installation, scope)).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 500));
    // The stopped walk reported nothing and recorded no refusal.
    expect(client.lastWindowsInstallationProofRefusal()).toBeUndefined();
    expect(client.windowsInstallationProofState(installation, scope)).toBeUndefined();
    // The cancelled scope starts nothing again; the shared scope proves in its own worker.
    expect(await client.provenWindowsInstallation([installation], scope)).toBeNull();
    expect(walks()).toBe(1);
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    await settled();
    expect((await client.provenWindowsInstallation([installation]))?.identity).toBe("volume:file-1");
    expect(client.lastWindowsInstallationProofRefusal()).toBeUndefined();
  });

  it("never queues a permission proof behind a running scope walk, and stops that walk when the scope is cancelled", async () => {
    // The first walk, the caller scope's, blocks its worker for 3 s and then leaves a marker; later walks, in any worker, answer at once.
    const marker = join(root, "scope-walk-finished");
    const started = join(root, "scope-walk-started");
    paths.mainDir = standInWorker(`const fs = require("node:fs");
      if (!fs.existsSync(${JSON.stringify(started)})) { fs.writeFileSync(${JSON.stringify(started)}, ""); const end = Date.now() + 3_000;
        while (Date.now() < end) {} fs.writeFileSync(${JSON.stringify(marker)}, ""); }
      ${READY}`);
    const scope = client.createWindowsInstallationProofScope();
    expect(await client.provenWindowsInstallation([installation], scope)).toBeNull();
    await vi.waitFor(() => expect(existsSync(started)).toBe(true));
    const asked = performance.now();
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    await settled();
    expect(performance.now() - asked).toBeLessThan(1_500);
    expect((await client.provenWindowsInstallation([installation]))?.identity).toBe("volume:file-1");
    expect(client.windowsInstallationProofState(installation, scope)?.state).toBe("pending");

    // Cancelled mid-walk: the scope's worker is stopped before the walk ends, and no refusal is recorded.
    client.cancelWindowsInstallationProofs(scope);
    await new Promise(resolve => setTimeout(resolve, 3_500));
    expect(existsSync(marker)).toBe(false);
    expect(client.windowsInstallationProofState(installation, scope)).toBeUndefined();
    expect(client.lastWindowsInstallationProofRefusal()).toBeUndefined();
    expect((await client.provenWindowsInstallation([installation]))?.identity).toBe("volume:file-1");
  });

  it("forgets a cancelled scope's settled proof and hands out nothing from it again", async () => {
    paths.mainDir = standInWorker(READY);
    const scope = client.createWindowsInstallationProofScope();
    expect(await client.provenWindowsInstallation([installation], scope)).toBeNull();
    await vi.waitFor(() => expect(client.windowsInstallationProofState(installation, scope)?.state).toBe("ready"));
    const proven = await client.provenWindowsInstallation([installation], scope);
    expect(proven?.identity).toBe("volume:file-1");
    client.cancelWindowsInstallationProofs(scope);
    expect(client.windowsInstallationProofState(installation, scope)).toBeUndefined();
    expect(proven?.stillCurrent()).toBe(false);
    expect(await proven?.revalidate()).toBe(false);
    expect(await client.provenWindowsInstallation([installation], scope)).toBeNull();
    expect(walks()).toBe(1);
  });

  it("starts no new proof when a scope is cancelled while its validation is pending", async () => {
    paths.mainDir = standInWorker(`setTimeout(() => { ${READY} }, request.validationOf === undefined ? 0 : 300);`);
    const scope = client.createWindowsInstallationProofScope();
    expect(await client.provenWindowsInstallation([installation], scope)).toBeNull();
    await vi.waitFor(() => expect(client.windowsInstallationProofState(installation, scope)?.state).toBe("ready"));
    const validating = client.provenWindowsInstallation([installation], scope);
    await vi.waitFor(() => expect(permissionEvents().some(event => event.phase === "start" && event.validationOf !== undefined)).toBe(true));
    client.cancelWindowsInstallationProofs(scope);
    expect(await validating).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(walks()).toBe(1);
    expect(client.windowsInstallationProofState(installation, scope)).toBeUndefined();
    expect(client.lastWindowsInstallationProofRefusal()).toBeUndefined();
  });

  it("dispatches nothing when a scope is cancelled while the installation fingerprint is read", async () => {
    paths.mainDir = standInWorker(READY);
    const scope = client.createWindowsInstallationProofScope();
    const asking = client.provenWindowsInstallation([installation], scope);
    client.cancelWindowsInstallationProofs(scope);
    expect(await asking).toBeNull();
    expect(walks()).toBe(0);
    expect(client.windowsInstallationProofState(installation, scope)).toBeUndefined();
  });

  it("keeps each scope's proof to itself: one scope neither cancels another's nor hands it its verdict", async () => {
    paths.mainDir = standInWorker(`setTimeout(() => { ${READY} }, request.validationOf === undefined ? 200 : 0);`);
    const older = client.createWindowsInstallationProofScope();
    const newer = client.createWindowsInstallationProofScope();
    expect(await client.provenWindowsInstallation([installation], older)).toBeNull();
    expect(await client.provenWindowsInstallation([installation], newer)).toBeNull();
    expect(walks()).toBe(2);
    client.cancelWindowsInstallationProofs(older);
    await vi.waitFor(() => expect(client.windowsInstallationProofState(installation, newer)?.state).toBe("ready"));
    expect((await client.provenWindowsInstallation([installation], newer))?.identity).toBe("volume:file-1");
    expect(client.windowsInstallationProofState(installation, older)).toBeUndefined();

    // A settled proof of one scope is not another's: the next scope walks for itself.
    const next = client.createWindowsInstallationProofScope();
    expect(await client.provenWindowsInstallation([installation], next)).toBeNull();
    expect(walks()).toBe(3);
    client.cancelWindowsInstallationProofs(newer);
    await vi.waitFor(() => expect(client.windowsInstallationProofState(installation, next)?.state).toBe("ready"));
    expect((await client.provenWindowsInstallation([installation], next))?.identity).toBe("volume:file-1");
    client.cancelWindowsInstallationProofs(next);
  });

  it("keeps the main event loop running while the walk is busy", async () => {
    paths.mainDir = standInWorker(`const end = Date.now() + 600; while (Date.now() < end) {}
      parentPort.postMessage({ id: request.id, identity: "volume:file", elapsedMs: 600 });`);
    await client.provenWindowsInstallation([installation]);
    const ticks: number[] = [];
    const timer = setInterval(() => ticks.push(Date.now()), 20);
    await settled();
    clearInterval(timer);
    expect(ticks.length).toBeGreaterThanOrEqual(10);
  });

  it.runIf(process.platform === "win32")("finds no proof for a user-writable installation with the shipped walk", async () => {
    paths.mainDir = builtWorkerDir;
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    await settled();
    expect(client.windowsInstallationProofState(installation)?.state).toBe("refused");
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
  });
});
