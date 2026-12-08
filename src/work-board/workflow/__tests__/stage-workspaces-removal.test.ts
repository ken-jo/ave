import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { aveHome } from "../../../shared/ave-home.js";
import { pinWindowsPaths } from "../../../shared/windows-path-facts.js";
import type { HostGit } from "../host-git.js";
import { holdDir, type OwnedDir } from "../owned-fs.js";
import { createStageRemovalRetry } from "../stage-removal-retry.js";
import type { RunRef } from "../stage-workspace.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { ADMIN_MARK, adminPinOf, JOIN_DIR, RUN_FILE, runRootOf, stageMarkerOf, stagePinOf } from "../workspace-layout.js";
import type { WorkspaceRecord } from "../workspace-record.js";
import { removeTree, stageOf } from "./stage-fixtures.js";
import { gitFixture } from "./stage-git-fixture.js";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, rmdirSync: vi.fn(fs.rmdirSync), unlinkSync: vi.fn(fs.unlinkSync) };
});

vi.mock("../../../shared/windows-path-facts.js", async importOriginal => {
  const facts = await importOriginal<typeof import("../../../shared/windows-path-facts.js")>();
  return { ...facts, pinWindowsPaths: vi.fn(facts.pinWindowsPaths) };
});

let base: string;
const providers: ReturnType<typeof createStageWorkspaceProvider>[] = [];
const run: RunRef = { runId: "deferred-removal", runKey: "key", itemId: 1 };
const stage = stageOf("stage");
const busy = Object.assign(new Error("folder is busy"), { code: "EBUSY" });

withSourceHostResources();

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "stage-removal-"));
  vi.stubEnv("AVE_HOME", base);
});

afterEach(() => {
  for (const provider of providers.splice(0)) provider.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTree(base);
});

function startProvider() {
  const provider = createStageWorkspaceProvider();
  providers.push(provider);
  return provider;
}

async function deferRemoval({ provider, run: ref } = { provider: startProvider(), run }) {
  expect(await provider.open(ref, ref.projectRoot)).toMatchObject({ ok: true });
  const prepared = await provider.prepare(ref, stage, 1);
  if (!prepared.ok) throw new Error(`prepare refused: ${prepared.code}`);
  const folder = prepared.workspace.root;
  const runRoot = dirname(folder);
  const dir = holdDir(runRoot);
  const owned = Object.getPrototypeOf(dir) as OwnedDir;
  const remove = owned.remove;
  let locked = true;
  const calls = vi.fn<typeof remove>();
  vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, identity, reparse, signal, pin) {
    if (this.path === runRoot && name === stage.id) {
      calls(name, identity);
      if (locked) return Promise.reject(busy);
    }
    return remove.call(this, name, identity, reparse, signal, pin);
  });
  vi.useFakeTimers();
  await expect(provider.release(ref, [stage.id])).rejects.toBe(busy);
  const record = () => JSON.parse(readFileSync(join(runRoot, RUN_FILE), "utf8")) as WorkspaceRecord;
  const identity = record().stages[stage.id]?.pendingRemoval?.id;
  expect(identity?.split("+")[0]).toBe(dir.entryId(stage.id));
  expect(record().stages[stage.id]?.pendingRemoval).toMatchObject({ name: stage.id, id: identity });
  return { provider, folder, runRoot, identity, calls, record, unlock: () => { locked = false; } };
}

it("backs off from 30 seconds to one hour and debounces bursts for three seconds", async () => {
  vi.useFakeTimers();
  const retry = createStageRemovalRetry();
  const first = vi.fn(async () => false);
  const second = vi.fn(async () => true);
  retry.schedule("first", first);
  await vi.advanceTimersByTimeAsync(29_000);
  retry.schedule("second", second);
  await vi.advanceTimersByTimeAsync(2_999);
  expect(first).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(27_000);
  expect(second).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(33_000);
  expect(first).toHaveBeenCalledTimes(2);
  for (const [index, delay] of [120, 240, 480, 960, 1920, 3600, 3600].entries()) {
    await vi.advanceTimersByTimeAsync(delay * 1000 - 1);
    expect(first).toHaveBeenCalledTimes(index + 2);
    await vi.advanceTimersByTimeAsync(1);
    expect(first).toHaveBeenCalledTimes(index + 3);
  }
  retry.dispose();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(first).toHaveBeenCalledTimes(9);
  expect(vi.getTimerCount()).toBe(0);
});

it("leaves the stage to an explicit release when its pinned anchor no longer matches", async () => {
  const deferred = await deferRemoval();
  const originalId = holdDir(deferred.folder).id;
  unlinkSync(join(deferred.folder, stageMarkerOf(run.runId, stage.id)));
  deferred.provider.dispose();
  deferred.unlock();
  const restarted = startProvider();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(deferred.calls).toHaveBeenCalledTimes(1);
  expect(holdDir(deferred.folder).id).toBe(originalId);
  expect(deferred.record().stages[stage.id]?.pendingRemoval?.id).toBe(deferred.identity);
  await restarted.release(run, [stage.id]);
  expect(existsSync(deferred.folder)).toBe(false);
  expect(deferred.record().stages[stage.id]).toBeUndefined();
});

it.each(["keep", "drop"] as const)("stops the original %s release at the busy stage until explicitly requested again", async output => {
  const provider = createStageWorkspaceProvider({ removable: async () => () => true });
  providers.push(provider);
  expect(await provider.open(run, undefined)).toMatchObject({ ok: true });
  const first = await provider.prepare(run, stage, 1);
  const second = await provider.prepare(run, stageOf("second"), 1);
  if (!first.ok || !second.ok) throw new Error("prepare refused");
  const root = dirname(first.workspace.root);
  const owned = Object.getPrototypeOf(holdDir(root)) as OwnedDir;
  const remove = owned.remove;
  let locked = true;
  vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, identity, reparse, signal, pin) {
    return this.path === root && name === stage.id && locked ? Promise.reject(busy) : remove.call(this, name, identity, reparse, signal, pin);
  });
  vi.useFakeTimers();
  await expect(output === "keep" ? provider.release(run, "all") : provider.discard(new Map())).rejects.toBe(busy);
  expect(existsSync(second.workspace.root)).toBe(true);
  locked = false;
  await vi.advanceTimersByTimeAsync(30_000);
  await provider.release(run, []);
  expect(existsSync(first.workspace.root)).toBe(false);
  expect(existsSync(second.workspace.root)).toBe(true);
  if (output === "keep") await provider.release(run, "all");
  else await provider.discard(new Map());
  expect(existsSync(second.workspace.root)).toBe(false);
  expect(existsSync(root)).toBe(output === "keep");
});

it("retries only the recorded stage before an unpinned Git stage", async () => {
  const fixture = gitFixture();
  const reached = deferred<void>();
  const resume = deferred<void>();
  const second = stageOf("second");
  const handle = fixture.start({ git: {
    ...fixture.git,
    async run(cwd, args, call) {
      const answer = await fixture.git.run(cwd, args, call);
      if (args[0] === "worktree" && args[1] === "add" && args.at(-2)?.endsWith(second.id)) {
        reached.resolve();
        await resume.promise;
      }
      return answer;
    },
  } });
  let preparing: ReturnType<typeof handle.provider.prepare> | undefined;
  try {
    const { provider, run: ref } = handle;
    const opened = await provider.open(ref, fixture.repo);
    if (!opened.ok) throw new Error("open refused");
    const root = opened.workspace.runRoot;
    expect(await provider.prepare(ref, stage, 1)).toMatchObject({ ok: true });
    preparing = provider.prepare(ref, second, 1);
    await Promise.race([reached.promise, preparing.then(() => { throw new Error("prepare returned early"); })]);
    provider.dispose();
    const folder = join(root, second.id);
    const admin = readFileSync(join(folder, ".git"), "utf8").trim().slice("gitdir: ".length);
    const sentinel = join(admin, "sentinel");
    writeFileSync(sentinel, "keep this registration");
    const record = () => JSON.parse(readFileSync(join(root, RUN_FILE), "utf8")) as WorkspaceRecord;
    const owned = Object.getPrototypeOf(holdDir(root)) as OwnedDir;
    const remove = owned.remove;
    const blocked = vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, id, reparse, signal, pin) {
      if (this.path === root && name === stage.id) return Promise.reject(busy);
      return remove.call(this, name, id, reparse, signal, pin);
    });
    const retry = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(retry);
    handle.provider = retry;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await expect(retry.release(ref, "all")).rejects.toBe(busy);
    blocked.mockRestore();
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    await retry.release(ref, []);
    expect(existsSync(join(root, stage.id))).toBe(false);
    expect(readFileSync(sentinel, "utf8")).toBe("keep this registration");
    expect(existsSync(folder)).toBe(true);
    expect(record().registrations[second.id]).toBeUndefined();
    expect(record().stages[second.id]).toMatchObject({ ready: false });
    expect(existsSync(join(dirname(root), adminPinOf(basename(root), second.id)))).toBe(false);
  } finally {
    vi.useRealTimers();
    resume.resolve();
    await preparing?.catch(() => undefined);
    await fixture.done();
  }
});

it("aborts active-run startup scratch cleanup during a busy unlink delay", async () => {
  const provider = startProvider();
  const opened = await provider.open(run, undefined);
  if (!opened.ok) throw new Error("open refused");
  const scratch = join(opened.workspace.runRoot, "_ignore-interrupted");
  mkdirSync(scratch);
  const file = join(scratch, "busy-file");
  writeFileSync(file, "kept");
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const blocked = vi.fn(() => { throw busy; });
  const unlink = vi.mocked(unlinkSync);
  unlink.mockImplementation(path => path.toString() === file ? blocked() : fs.unlinkSync(path));
  try {
    vi.useFakeTimers();
    const sweep = provider.sweep([run.runId]);
    await vi.advanceTimersByTimeAsync(0);
    expect(blocked).toHaveBeenCalledTimes(1);
    provider.dispose();
    unlink.mockImplementation(fs.unlinkSync);
    await vi.advanceTimersByTimeAsync(1_000);
    await sweep;
    expect(readFileSync(file, "utf8")).toBe("kept");
  } finally {
    unlink.mockImplementation(fs.unlinkSync);
  }
});

it("finishes a retired stage after interruption at the final rmdir and preserves its reused name", async () => {
  const deferred = await deferRemoval();
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const markerName = stageMarkerOf(run.runId, stage.id);
  let interruptedAt: string | undefined;
  const rmdir = vi.mocked(rmdirSync);
  rmdir.mockImplementation(path => {
    const dir = path.toString();
    if (dir !== deferred.folder && !dir.endsWith(".retired")) return fs.rmdirSync(path);
    interruptedAt = dir;
    expect(existsSync(join(dir, markerName))).toBe(false);
    throw new Error("interrupted at final rmdir");
  });
  deferred.unlock();
  try {
    await vi.advanceTimersByTimeAsync(30_000);
  } finally {
    rmdir.mockImplementation(fs.rmdirSync);
  }
  deferred.provider.dispose();
  if (interruptedAt === undefined) throw new Error("final rmdir was not reached");
  const interruptedMarker = join(interruptedAt, markerName);
  // Keep the last on-disk state reached before the interrupted rmdir, including on implementations with a synchronous rollback.
  if (existsSync(interruptedMarker)) unlinkSync(interruptedMarker);
  if (interruptedAt !== deferred.folder) {
    mkdirSync(deferred.folder);
    writeFileSync(join(deferred.folder, "new"), "replacement");
  }

  startProvider();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(existsSync(interruptedAt)).toBe(false);
  expect(readFileSync(join(deferred.folder, "new"), "utf8")).toBe("replacement");
  expect(deferred.record().stages[stage.id]).toBeUndefined();
});

it("preserves a replacement stage and the original Git registration intent after retirement", async () => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    const pending = await deferRemoval(handle);
    const registration = pending.record().registrations[stage.id];
    if (registration === undefined) throw new Error("registration missing");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let retired: string | undefined;
    vi.mocked(rmdirSync).mockImplementation(path => {
      if (!path.toString().endsWith(`.${stage.id}.stage.pin.retired`)) return fs.rmdirSync(path);
      retired = path.toString();
      throw new Error("interrupted stage retirement");
    });
    pending.unlock();
    await vi.advanceTimersByTimeAsync(30_000);
    await handle.provider.release(handle.run, []);
    handle.provider.dispose();
    vi.mocked(rmdirSync).mockImplementation(fs.rmdirSync);
    if (retired === undefined) throw new Error("stage retirement was not reached");
    mkdirSync(pending.folder);
    const sentinel = join(pending.folder, "replacement");
    writeFileSync(sentinel, "replacement stage");

    const restarted = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(restarted);
    await restarted.release(handle.run, []);
    await vi.advanceTimersByTimeAsync(30_000);
    await restarted.release(handle.run, []);
    await vi.advanceTimersByTimeAsync(60_000);
    await restarted.release(handle.run, []);
    expect(existsSync(retired)).toBe(false);
    expect(readFileSync(sentinel, "utf8")).toBe("replacement stage");
    const record = pending.record();
    expect(record.registrations[stage.id]).toEqual(registration);
    expect(record.stages[stage.id]?.pendingRemoval?.registration).toBe(JSON.stringify(registration));
    expect(existsSync(registration.admin)).toBe(true);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fixture.done();
  }
});

it("finishes a retired Git registration after its final removal was interrupted", async () => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    const deferred = await deferRemoval(handle);
    const registration = deferred.record().registrations[stage.id];
    if (registration === undefined) throw new Error("registration missing");
    let interruptedAt: string | undefined;
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const rmdir = vi.mocked(rmdirSync);
    rmdir.mockImplementation(path => {
      const dir = path.toString();
      if (dir !== registration.admin && !dir.endsWith(`.${stage.id}.pin.retired`)) return fs.rmdirSync(path);
      interruptedAt = dir;
      expect(existsSync(join(dir, ADMIN_MARK))).toBe(false);
      throw new Error("interrupted registration rmdir");
    });
    deferred.unlock();
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      await handle.provider.release(handle.run, []);
    } finally {
      rmdir.mockImplementation(fs.rmdirSync);
    }
    handle.provider.dispose();
    if (interruptedAt === undefined) throw new Error("registration rmdir was not reached");
    for (const name of [ADMIN_MARK, "gitdir"]) {
      const file = join(interruptedAt, name);
      if (existsSync(file)) unlinkSync(file);
    }

    const restarted = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(restarted);
    await restarted.release(handle.run, []);
    await vi.advanceTimersByTimeAsync(30_000);
    await restarted.release(handle.run, []);
    expect(existsSync(interruptedAt)).toBe(false);
    expect(deferred.record().registrations[stage.id]).toBeUndefined();
    await restarted.release(handle.run, "all");
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fixture.done();
  }
});

it("retains a locked stage and clears its entry after retrying with the recorded identity", async () => {
  const deferred = await deferRemoval();
  expect(await deferred.provider.prepare(run, stage, 2)).toEqual({ ok: false, code: "workspace-unavailable" });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(deferred.calls).toHaveBeenCalledTimes(3);
  expect(deferred.record().stages[stage.id]?.pendingRemoval?.id).toBe(deferred.identity);
  deferred.unlock();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(deferred.calls).toHaveBeenLastCalledWith(stage.id, deferred.identity);
  expect(existsSync(deferred.folder)).toBe(false);
  expect(deferred.record().stages[stage.id]).toBeUndefined();
});

it("disposal aborts a provider retry sleeping between busy unlink attempts", async () => {
  const deferred = await deferRemoval();
  const file = join(deferred.folder, "busy-file");
  writeFileSync(file, "kept");
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const blocked = vi.fn(() => { throw busy; });
  const unlink = vi.mocked(unlinkSync);
  unlink.mockImplementation(path => path.toString() === file ? blocked() : fs.unlinkSync(path));
  try {
    deferred.unlock();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(blocked).toHaveBeenCalledTimes(1);
    deferred.provider.dispose();
    unlink.mockImplementation(fs.unlinkSync);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readFileSync(file, "utf8")).toBe("kept");
    expect(deferred.record().stages[stage.id]?.pendingRemoval).toBeDefined();
  } finally {
    unlink.mockImplementation(fs.unlinkSync);
  }
});

it("picks up pending removal on construction after the old provider is disposed", async () => {
  const deferred = await deferRemoval();
  deferred.provider.dispose();
  deferred.unlock();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(deferred.calls).toHaveBeenCalledTimes(1);
  expect(existsSync(deferred.folder)).toBe(true);
  startProvider();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(deferred.calls).toHaveBeenCalledTimes(2);
  expect(deferred.record().stages[stage.id]).toBeUndefined();
  expect(existsSync(deferred.folder)).toBe(false);
});

it("leaves a pending removal in place when another folder has taken the stage name", async () => {
  const deferred = await deferRemoval();
  const original = join(deferred.runRoot, "old-stage");
  renameSync(deferred.folder, original);
  mkdirSync(deferred.folder);
  writeFileSync(join(deferred.folder, "keep"), "replacement");
  deferred.unlock();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(deferred.calls).toHaveBeenCalledTimes(1);
  expect(deferred.record().stages[stage.id]?.pendingRemoval?.id).toBe(deferred.identity);
  expect(readFileSync(join(deferred.folder, "keep"), "utf8")).toBe("replacement");
  expect(await deferred.provider.prepare(run, stage, 2)).toEqual({ ok: false, code: "workspace-unavailable" });
  expect(existsSync(original)).toBe(true);
});

it("unlinks a nested directory link without removing anything from its target", async () => {
  const parent = join(base, "real-parent");
  const alias = join(base, "alias");
  const link = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(join(parent, "home"), { recursive: true });
  symlinkSync(parent, alias, link);
  vi.stubEnv("AVE_HOME", join(alias, "home"));
  const deferred = await deferRemoval();
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "outside");
  symlinkSync(outside, join(deferred.folder, "link"), link);
  deferred.unlock();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(deferred.calls).toHaveBeenLastCalledWith(stage.id, deferred.identity);
  expect(existsSync(deferred.folder)).toBe(false);
  expect(readFileSync(join(outside, "keep"), "utf8")).toBe("outside");
});

it("finishes removing the Git registration after the stage folder goes", async () => {
  const git = gitFixture();
  const handle = git.start();
  providers.push(handle.provider);
  try {
    const deferred = await deferRemoval(handle);
    const registration = deferred.record().registrations[stage.id];
    expect(registration).toBeDefined();
    if (registration === undefined) throw new Error("missing worktree registration");
    expect(existsSync(registration.admin)).toBe(true);
    deferred.unlock();
    // A trusted call binds the queued job before the startup scan sees it.
    handle.provider.dispose();
    const restarted = createStageWorkspaceProvider({ git: git.git });
    providers.push(restarted);
    handle.provider = restarted;
    await restarted.release(handle.run, []);
    await vi.advanceTimersByTimeAsync(30_000);
    // Wait behind the timer's filesystem work in the same run queue.
    await restarted.release(handle.run, []);
    expect(existsSync(deferred.folder)).toBe(false);
    expect(existsSync(registration.admin)).toBe(false);
    expect(deferred.record().registrations[stage.id]).toBeUndefined();
    expect(deferred.record().stages[stage.id]).toBeUndefined();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await git.done();
  }
});

it.skipIf(process.platform !== "win32").each(["stage", "registration"] as const)("applies opaque reparse checks to the retried %s", async target => {
  const git = gitFixture();
  const handle = git.start();
  providers.push(handle.provider);
  const native = await vi.importActual<typeof import("../../../shared/windows-path-facts.js")>("../../../shared/windows-path-facts.js");
  const pin = vi.mocked(pinWindowsPaths);
  try {
    const pending = await deferRemoval(handle);
    const registration = pending.record().registrations[stage.id];
    if (registration === undefined) throw new Error("missing registration");
    const opaque = join(target === "stage" ? pending.folder : registration.admin, "opaque");
    mkdirSync(opaque);
    writeFileSync(join(opaque, "keep"), "child");
    const opaquePath = realpathSync.native(opaque);
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const reached = deferred<void>();
    vi.mocked(rmdirSync).mockImplementation(path => {
      if (path.toString() === opaque) reached.resolve();
      fs.rmdirSync(path);
    });
    pin.mockImplementation((paths, options) => native.pinWindowsPaths(paths, options)
      .map((facts, index) => paths[index] === opaquePath ? { ...facts, reparseTag: 1 } : facts));
    pending.unlock();
    handle.provider.dispose();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    handle.provider = createStageWorkspaceProvider({ git: git.git });
    await handle.provider.release(handle.run, []);
    await vi.advanceTimersByTimeAsync(30_000);
    // The retry reaches the opaque entry after its real Git checks, then sleeps between its busy attempts there.
    await reached.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await handle.provider.release(handle.run, []);
    // The opaque entry is unlinked as a link, never entered.
    expect(vi.mocked(rmdirSync).mock.calls.some(([path]) => path.toString() === opaque)).toBe(true);
    expect(vi.mocked(unlinkSync).mock.calls.some(([path]) => path.toString() === join(opaque, "keep"))).toBe(false);
    expect(readFileSync(join(opaque, "keep"), "utf8")).toBe("child");
    expect(existsSync(pending.folder)).toBe(target === "stage");
    expect(pending.record().stages[stage.id]?.pendingRemoval?.id).toBe(pending.identity);
  } finally {
    pin.mockImplementation(native.pinWindowsPaths);
    vi.mocked(rmdirSync).mockImplementation((await vi.importActual<typeof import("node:fs")>("node:fs")).rmdirSync);
    vi.useRealTimers();
    await git.done();
  }
});

/** The project root as the provider keys a run folder by it. */
function projectKey(root: string | undefined): string | undefined {
  if (root === undefined) return undefined;
  const real = realpathSync.native(root);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

type Crash = { readonly crashed: boolean; restore(): void };

/** Stops the host at the first run-record write the predicate matches: that write and every later write, removal and Git call fail. */
async function crashAt(predicate: (file: WorkspaceRecord) => boolean): Promise<Crash & { git(git: HostGit): HostGit }> {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const owned = Object.getPrototypeOf(holdDir(base)) as OwnedDir;
  const write = owned.writeFileAtomic;
  const remove = owned.remove;
  let dead = false;
  const stopped = () => new Error("host stopped");
  const writes = vi.spyOn(owned, "writeFileAtomic").mockImplementation(function (this: OwnedDir, name, value) {
    if (!dead && name === RUN_FILE && predicate(JSON.parse(value) as WorkspaceRecord)) dead = true;
    if (dead) throw stopped();
    return write.call(this, name, value);
  });
  const removes = vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, ...args) {
    return dead ? Promise.reject(stopped()) : remove.apply(this, args);
  });
  vi.mocked(unlinkSync).mockImplementation(path => { if (dead) throw stopped(); fs.unlinkSync(path); });
  vi.mocked(rmdirSync).mockImplementation(path => { if (dead) throw stopped(); fs.rmdirSync(path); });
  return {
    get crashed() { return dead; },
    git: git => ({ ...git, run: (cwd, args, call) => dead ? Promise.reject(stopped()) : git.run(cwd, args, call) }),
    restore() {
      writes.mockRestore();
      removes.mockRestore();
      vi.mocked(unlinkSync).mockImplementation(fs.unlinkSync);
      vi.mocked(rmdirSync).mockImplementation(fs.rmdirSync);
    },
  };
}

const windows = {
  // A record main wrote, stopped after making the stage folder and before recording its directory ID. A Git stage then has no
  // registration yet, which is the state the next window reaches.
  "a legacy row without a directory ID": { kinds: ["folder"], crash: undefined },
  "the stage row write that records the directory ID": { kinds: ["folder", "git"], crash: (file: WorkspaceRecord) => file.stages[stage.id]?.dir !== undefined },
  "the row write that records the stage's Git registration": { kinds: ["git"], crash: (file: WorkspaceRecord) => file.registrations[stage.id] !== undefined },
  "the row write that records the integration registration": { kinds: ["git"], crash: (file: WorkspaceRecord) => file.registrations[JOIN_DIR] !== undefined },
} as const;
const entries = ["release", "discard", "startup sweep", "provisional recovery"] as const;
const matrix = Object.entries(windows).flatMap(([window, { kinds }]) => kinds.flatMap(kind => entries
  .filter(entry => entry !== "provisional recovery" || kind === "git").map(entry => ({ window: window as keyof typeof windows, kind, entry }))));

it.each(matrix)("finishes $kind cleanup through $entry after a stop at $window, as main does", async ({ window, kind, entry }) => {
  const fixture = kind === "git" ? gitFixture() : undefined;
  try {
    const crash = await crashAt(windows[window].crash ?? (() => false));
    const ref = fixture === undefined ? run : { ...run, projectRoot: fixture.repo };
    const provider = createStageWorkspaceProvider({ git: fixture === undefined ? undefined : crash.git(fixture.git) });
    const opened = await provider.open(ref, ref.projectRoot).catch(() => undefined);
    const runRoot = runRootOf(aveHome(), projectKey(ref.projectRoot), ref.itemId, ref.runId);
    if (opened?.ok === true) await provider.prepare(ref, stage, 1).catch(() => undefined);
    provider.dispose();
    crash.restore();
    const recordPath = join(runRoot, RUN_FILE);
    if (windows[window].crash === undefined) {
      const file = JSON.parse(readFileSync(recordPath, "utf8")) as WorkspaceRecord;
      const row = file.stages[stage.id];
      if (row === undefined) throw new Error("stage missing");
      delete row.dir;
      row.ready = false;
      delete file.registrations[stage.id];
      writeFileSync(recordPath, JSON.stringify(file));
    } else {
      expect(crash.crashed).toBe(true);
    }
    expect(existsSync(recordPath)).toBe(true);
    const folder = join(runRoot, stage.id);

    const next = createStageWorkspaceProvider({ git: fixture?.git, removable: async () => () => true });
    providers.push(next);
    const projects = new Map(ref.projectRoot === undefined ? [] : [[ref.runId, { itemId: ref.itemId, projectRoot: ref.projectRoot }]]);
    const verified = vi.fn();
    if (entry === "release") await next.release(ref, "all");
    else if (entry === "discard") await next.discard(projects);
    else if (entry === "startup sweep") await next.sweep([], new Map([...projects].map(([id, project]) => [id, project.projectRoot])));
    else await next.sweep([], new Map([...projects].map(([id, project]) => [id, project.projectRoot])), { projects, onVerified: verified });
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(recordPath)).toBe(entry === "release" && kind === "folder");
    expect(existsSync(runRoot)).toBe(entry === "release" && kind === "folder");
    if (entry === "provisional recovery") expect(verified).toHaveBeenCalledWith(ref.runId);
    if (fixture !== undefined) expect(fixture.userGit(fixture.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
  } finally {
    await fixture?.done();
  }
});

it.each(["stage release", "integration release", "retry"] as const)("commits no run record change after disposal during the %s removal", async action => {
  const fixture = action === "integration release" ? gitFixture() : undefined;
  const owned = Object.getPrototypeOf(holdDir(base)) as OwnedDir;
  const remove = owned.remove;
  try {
    const pending = action === "retry" ? await deferRemoval() : undefined;
    const provider = pending?.provider ?? createStageWorkspaceProvider({ git: fixture?.git });
    providers.push(provider);
    const ref = fixture === undefined ? run : { ...run, projectRoot: fixture.repo };
    let runRoot = pending?.runRoot;
    if (pending === undefined) {
      const opened = await provider.open(ref, ref.projectRoot);
      if (!opened.ok) throw new Error("open refused");
      runRoot = opened.workspace.runRoot;
      expect(await provider.prepare(ref, stage, 1)).toMatchObject({ ok: true });
      // A whole-run release takes the stage first; only the integration folder's removal is followed by disposal.
      if (action === "integration release") await provider.release(ref, [stage.id]);
    }
    if (runRoot === undefined) throw new Error("run root missing");
    const recordPath = join(runRoot, RUN_FILE);
    const before = readFileSync(recordPath, "utf8");
    const target = action === "integration release" ? JOIN_DIR : stage.id;
    let reached = false;
    vi.spyOn(owned, "remove").mockImplementation(async function (this: OwnedDir, name, id, reparse, signal, pin) {
      await remove.call(this, name, id, reparse, signal, pin);
      if (this.path === runRoot && name === target) {
        reached = true;
        provider.dispose();
      }
    });
    if (pending !== undefined) await vi.advanceTimersByTimeAsync(30_000);
    else await expect(provider.release(ref, action === "stage release" ? [stage.id] : "all")).rejects.toThrow();
    expect(reached).toBe(true);
    expect(existsSync(join(runRoot, target))).toBe(false);
    expect(readFileSync(recordPath, "utf8")).toBe(before);
  } finally {
    vi.useRealTimers();
    await fixture?.done();
  }
});

it("starts only the recorded retry on construction, leaving another run's unpinned Git stage alone", async () => {
  const fixture = gitFixture();
  const reached = deferred<void>();
  const resume = deferred<void>();
  const second = stageOf("second");
  const handle = fixture.start({ git: {
    ...fixture.git,
    async run(cwd, args, call) {
      const answer = await fixture.git.run(cwd, args, call);
      if (args[0] === "worktree" && args[1] === "add" && args.at(-2)?.endsWith(second.id)) {
        reached.resolve();
        await resume.promise;
      }
      return answer;
    },
  } });
  let preparing: ReturnType<typeof handle.provider.prepare> | undefined;
  try {
    const opened = await handle.provider.open(handle.run, fixture.repo);
    if (!opened.ok) throw new Error("open refused");
    const gitRoot = opened.workspace.runRoot;
    preparing = handle.provider.prepare(handle.run, second, 1);
    await Promise.race([reached.promise, preparing.then(() => { throw new Error("prepare returned early"); })]);
    handle.provider.dispose();
    const unpinned = join(gitRoot, second.id);
    const admin = readFileSync(join(unpinned, ".git"), "utf8").trim().slice("gitdir: ".length);
    writeFileSync(join(admin, "sentinel"), "keep this registration");
    const gitRecord = readFileSync(join(gitRoot, RUN_FILE), "utf8");

    const pending = await deferRemoval();
    pending.provider.dispose();
    pending.unlock();
    const spy = vi.mocked((Object.getPrototypeOf(holdDir(gitRoot)) as OwnedDir).remove);
    spy.mockClear();
    const restarted = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(restarted);
    handle.provider = restarted;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(existsSync(pending.folder)).toBe(false);
    expect(pending.record().stages[stage.id]).toBeUndefined();
    expect(spy.mock.contexts.map(context => (context as OwnedDir).path).filter(path => path.startsWith(gitRoot))).toEqual([]);
    expect(readFileSync(join(admin, "sentinel"), "utf8")).toBe("keep this registration");
    expect(existsSync(unpinned)).toBe(true);
    expect(readFileSync(join(gitRoot, RUN_FILE), "utf8")).toBe(gitRecord);
  } finally {
    vi.useRealTimers();
    resume.resolve();
    await preparing?.catch(() => undefined);
    await fixture.done();
  }
});

it("re-prepares a pending stage through main's stale-entry removal once it is no longer busy", async () => {
  const pending = await deferRemoval();
  const pin = join(dirname(pending.runRoot), stagePinOf(basename(pending.runRoot), stage.id));
  expect(existsSync(pin)).toBe(true);
  pending.unlock();
  const prepared = await pending.provider.prepare(run, stage, 2);
  if (!prepared.ok) throw new Error(prepared.code);
  expect(pending.record().stages[stage.id]).toMatchObject({ ready: true, attempt: 2 });
  expect(pending.record().stages[stage.id]?.pendingRemoval).toBeUndefined();
  expect(existsSync(pin)).toBe(false);
  writeFileSync(join(prepared.workspace.root, "result"), "new attempt");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(readFileSync(join(prepared.workspace.root, "result"), "utf8")).toBe("new attempt");
  pending.provider.dispose();
  const restarted = startProvider();
  await restarted.release(run, "all");
  expect(existsSync(prepared.workspace.root)).toBe(false);
});
