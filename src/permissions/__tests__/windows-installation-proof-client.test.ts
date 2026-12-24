import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Worker } from "node:worker_threads";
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

  describe("with a worker of its own", () => {
    let own: { executable: string; roots: string[]; ownWorker: true };
    let release: string;
    const started: Worker[] = [];
    const exited: Worker[] = [];
    const onWorker = (worker: Worker): void => {
      started.push(worker);
      // A worker of the test before can still end now.
      worker.once("exit", () => { if (started.includes(worker)) exited.push(worker); });
    };

    beforeEach(() => {
      const folder = join(root, "PowerShell");
      mkdirSync(folder);
      writeFileSync(join(folder, "powershell.exe"), "fixture image");
      own = { executable: join(folder, "powershell.exe"), roots: [folder], ownWorker: true };
      release = join(root, "release");
      started.length = 0;
      exited.length = 0;
      process.on("worker", onWorker);
      // A walk of the Git tree holds its worker, as the shipped synchronous walk does.
      paths.mainDir = standInWorker(`const { existsSync } = require("node:fs");
        while (request.executable.endsWith("git.exe") && !existsSync(${JSON.stringify(release)})) {}
        parentPort.postMessage({ id: request.id, identity: "volume:file", elapsedMs: 7 });`);
    });
    afterEach(() => {
      writeFileSync(release, "");
      process.off("worker", onWorker);
    });

    it("walks and compares while another installation is still walked, then its worker ends", async () => {
      await client.provenWindowsInstallation([installation]);
      expect(await client.provenWindowsInstallation([own])).toBeNull();
      await vi.waitFor(() => expect(client.windowsInstallationProofState(own)?.state).toBe("ready"));
      expect(await client.provenWindowsInstallation([own])).toMatchObject({ identity: "volume:file" });
      expect(client.windowsInstallationProofState(installation)?.state).toBe("pending");
      expect(started).toHaveLength(2);
      client.endWindowsInstallationProof(own);
      await vi.waitFor(() => expect(exited).toEqual([started[1]]));
      expect(client.windowsInstallationProofState(own)).toBeUndefined();
      // The other walk is not touched and still gives its verdict.
      writeFileSync(release, "");
      await settled();
      expect(client.windowsInstallationProofState(installation)?.state).toBe("ready");
    });

    it("ends in the middle of a walk and keeps no verdict", async () => {
      const walking = { ...installation, ownWorker: true } as const;
      await client.provenWindowsInstallation([walking]);
      client.endWindowsInstallationProof(walking);
      expect(client.windowsInstallationProofState(walking)).toBeUndefined();
      await vi.waitFor(() => expect(exited).toHaveLength(1));
      expect(client.windowsInstallationProofState(walking)).toBeUndefined();
      expect(client.lastWindowsInstallationProofRefusal()).toBe("ended");
    });

    describe("that goes silent", () => {
      const turns = async (): Promise<void> => { for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve)); };
      /** Sends one message to the worker's client, as if the worker had posted it. */
      const say = async (message: unknown): Promise<void> => {
        // Not vi.waitFor: it moves the faked clock.
        while (started.length === 0) await turns();
        started[0]?.emit("message", message);
      };
      const requestId = (): unknown => permissionEvents().filter(event => event.event === "windows_installation_proof" && event.phase === "start").at(-1)?.proofRequestId;

      beforeEach(() => {
        paths.mainDir = standInWorker("");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      });
      afterEach(() => { vi.useRealTimers(); });

      it("keeps a walk that reports progress and gives up one that stops reporting", async () => {
        await client.provenWindowsInstallation([own]);
        for (let step = 0; step < 10; step += 1) {
          await vi.advanceTimersByTimeAsync(client.INSTALLATION_WORKER_SILENCE_MS - 1);
          await say({ id: requestId(), progress: true });
        }
        expect(client.windowsInstallationProofState(own)?.state).toBe("pending");
        await vi.advanceTimersByTimeAsync(client.INSTALLATION_WORKER_SILENCE_MS);
        await turns();
        expect(client.windowsInstallationProofState(own)).toBeUndefined();
        expect(client.lastWindowsInstallationProofRefusal()).toBe("timeout");
        vi.useRealTimers();
        await vi.waitFor(() => expect(exited).toHaveLength(1));
      });

      it("gives up a comparison that does not answer", async () => {
        await client.provenWindowsInstallation([own]);
        await say({ id: requestId(), identity: "volume:file", elapsedMs: 7 });
        await vi.waitFor(() => expect(client.windowsInstallationProofState(own)?.state).toBe("ready"));
        const walk = requestId();
        const comparing = client.provenWindowsInstallation([own]);
        await vi.waitFor(() => expect(requestId()).not.toBe(walk));
        await vi.advanceTimersByTimeAsync(client.INSTALLATION_WORKER_SILENCE_MS);
        expect(await comparing).toBeNull();
        expect(client.windowsInstallationProofState(own)).toBeUndefined();
        expect(client.lastWindowsInstallationProofRefusal()).toBe("timeout");
      });
    });

    it("starts no second walk after a failed comparison", async () => {
      paths.mainDir = standInWorker('parentPort.postMessage({ id: request.id, identity: request.validationOf === undefined ? "volume:file" : null, elapsedMs: 7 });');
      await client.provenWindowsInstallation([own]);
      await vi.waitFor(() => expect(client.windowsInstallationProofState(own)?.state).toBe("ready"));
      expect(await client.provenWindowsInstallation([own])).toBeNull();
      expect(client.windowsInstallationProofState(own)).toBeUndefined();
    });
  });

  it.runIf(process.platform === "win32")("finds no proof for a user-writable installation with the shipped walk", async () => {
    paths.mainDir = builtWorkerDir;
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
    await settled();
    expect(client.windowsInstallationProofState(installation)?.state).toBe("refused");
    expect(await client.provenWindowsInstallation([installation])).toBeNull();
  });
});
