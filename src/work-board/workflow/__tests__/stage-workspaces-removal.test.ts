import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pinWindowsPaths } from "../../../shared/windows-path-facts.js";
import { holdDir, type OwnedDir, OwnedFsError } from "../owned-fs.js";
import { createStageRemovalRetry } from "../stage-removal-retry.js";
import type { RunRef } from "../stage-workspace.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { ADMIN_MARK, JOIN_DIR, RUN_FILE, stageMarkerOf } from "../workspace-layout.js";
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

it("requires the original pinned stage anchor even if the directory ID still matches", async () => {
  const deferred = await deferRemoval();
  const originalId = holdDir(deferred.folder).id;
  const marker = join(deferred.folder, stageMarkerOf(run.runId, stage.id));
  if (existsSync(marker)) unlinkSync(marker);
  deferred.provider.dispose();
  deferred.unlock();
  startProvider();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(deferred.calls).toHaveBeenCalledTimes(1);
  expect(holdDir(deferred.folder).id).toBe(originalId);
  expect(deferred.record().stages[stage.id]?.pendingRemoval).toBeUndefined();
});

it("preserves the complete stage if the deletion record cannot be committed", async () => {
  const provider = startProvider();
  expect(await provider.open(run, undefined)).toMatchObject({ ok: true });
  const prepared = await provider.prepare(run, stage, 1);
  if (!prepared.ok) throw new Error(prepared.code);
  const folder = prepared.workspace.root;
  const data = join(folder, "data");
  writeFileSync(data, "before removal");
  const owned = Object.getPrototypeOf(holdDir(dirname(folder))) as OwnedDir;
  const write = owned.writeFileAtomic;
  vi.spyOn(owned, "writeFileAtomic").mockImplementation(function (this: OwnedDir, name, value) {
    if (name === RUN_FILE && (JSON.parse(value) as WorkspaceRecord).stages[stage.id]?.pendingRemoval !== undefined) {
      throw new Error("interrupted write");
    }
    return write.call(this, name, value);
  });
  await expect(provider.release(run, [stage.id])).rejects.toThrow("interrupted write");
  expect(readFileSync(data, "utf8")).toBe("before removal");
  expect(await provider.prepare(run, stage, 1)).toEqual(prepared);
});

it.each(["keep", "drop"] as const)("restarts whole-run cleanup with its original %s output decision", async output => {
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
  provider.dispose();
  locked = false;
  const restarted = startProvider();
  await vi.advanceTimersByTimeAsync(30_000);
  await restarted.release(run, []);
  expect(existsSync(second.workspace.root)).toBe(false);
  expect(existsSync(root)).toBe(output === "keep");
});

it("leaves the output in place when its ownership pin is unavailable during a deferred discard", async () => {
  const provider = createStageWorkspaceProvider({ removable: async () => () => true });
  providers.push(provider);
  const opened = await provider.open(run, undefined);
  if (!opened.ok || opened.workspace.kind !== "folder" || opened.workspace.outputDir === undefined) throw new Error("open refused");
  const prepared = await provider.prepare(run, stage, 1);
  if (!prepared.ok) throw new Error("prepare refused");
  const { runRoot, outputDir } = opened.workspace;
  const output = join(outputDir, "result.txt");
  writeFileSync(output, "result");
  const owned = Object.getPrototypeOf(holdDir(runRoot)) as OwnedDir;
  const remove = owned.remove;
  const mark = owned.mark;
  let locked = true;
  vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, id, reparse, signal, pin) {
    if (locked && name === stage.id && this.path === runRoot) return Promise.reject(busy);
    return remove.call(this, name, id, reparse, signal, pin);
  });
  vi.useFakeTimers();
  await expect(provider.discard(new Map())).rejects.toBe(busy);
  provider.dispose();
  locked = false;
  vi.spyOn(owned, "mark").mockImplementation(function (this: OwnedDir, name, pin) {
    if (this.path === outputDir) throw new OwnedFsError("changed", "output pin unavailable");
    return mark.call(this, name, pin);
  });

  startProvider();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(readFileSync(output, "utf8")).toBe("result");
});

it("leaves the integration folder in place when its ownership pin is unavailable during deferred release", async () => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    const opened = await handle.provider.open(handle.run, fixture.repo);
    if (!opened.ok) throw new Error("open refused");
    expect(await handle.provider.prepare(handle.run, stage, 1)).toMatchObject({ ok: true });
    const root = opened.workspace.runRoot;
    const integration = join(root, JOIN_DIR);
    const result = join(integration, "result.txt");
    writeFileSync(result, "result");
    const owned = Object.getPrototypeOf(holdDir(root)) as OwnedDir;
    const remove = owned.remove;
    const mark = owned.mark;
    const locked = vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, id, reparse, signal, pin) {
      if (name === stage.id && this.path === root) return Promise.reject(busy);
      return remove.call(this, name, id, reparse, signal, pin);
    });
    vi.useFakeTimers();
    await expect(handle.provider.release(handle.run, "all")).rejects.toBe(busy);
    locked.mockRestore();
    handle.provider.dispose();
    vi.spyOn(owned, "mark").mockImplementation(function (this: OwnedDir, name, pin) {
      if (this.path === integration) throw new OwnedFsError("changed", "integration pin unavailable");
      return mark.call(this, name, pin);
    });
    const restarted = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(restarted);
    await restarted.release(handle.run, []);
    await vi.advanceTimersByTimeAsync(30_000);
    await restarted.release(handle.run, []);
    expect(readFileSync(result, "utf8")).toBe("result");
    vi.restoreAllMocks();
    await restarted.release(handle.run, "all");
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fixture.done();
  }
});

it("keeps a Git registration and its contents when creation cannot publish its ownership pin", async () => {
  const fixture = gitFixture();
  const handle = fixture.start();
  const owned = Object.getPrototypeOf(holdDir(base)) as OwnedDir;
  const anchor = owned.anchor;
  let sentinel: string | undefined;
  const blocked = vi.spyOn(owned, "anchor").mockImplementation(function (this: OwnedDir, name, pin) {
    if (name === ADMIN_MARK) {
      sentinel = join(this.path, "keep");
      writeFileSync(sentinel, "registration contents");
      return Promise.reject(new OwnedFsError("changed", "registration pin unavailable"));
    }
    return anchor.call(this, name, pin);
  });
  try {
    expect(await handle.provider.open(handle.run, fixture.repo)).toMatchObject({ ok: false });
    if (sentinel === undefined) throw new Error("registration was not created");
    expect(readFileSync(sentinel, "utf8")).toBe("registration contents");
  } finally {
    blocked.mockRestore();
    await fixture.done();
  }
});

it("can remove a stage after revocation during Git setup, before checkout", async () => {
  const fixture = gitFixture();
  let current = true;
  const handle = fixture.start({ git: {
    ...fixture.git,
    async run(cwd, args, call) {
      const result = await fixture.git.run(cwd, args, call);
      if (args[0] === "worktree" && args[1] === "add" && args.includes("--detach")) current = false;
      return result;
    },
  } });
  try {
    expect(await handle.provider.open(handle.run, fixture.repo)).toMatchObject({ ok: true });
    expect(await handle.provider.prepare(handle.run, stage, 1, () => current)).toEqual({ ok: false, code: "workspace-unavailable" });
    expect(fixture.userGit(fixture.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(2);
    handle.provider.dispose();
    const restarted = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(restarted);
    expect(await restarted.prepare(handle.run, stage, 2)).toMatchObject({ ok: true });
    await restarted.release(handle.run, "all");
  } finally {
    await fixture.done();
  }
});

it("restarts Git stage cleanup from ownership committed before registration persistence", async () => {
  const fixture = gitFixture();
  const handle = fixture.start();
  const opened = await handle.provider.open(handle.run, fixture.repo);
  if (!opened.ok) throw new Error("open refused");
  const owned = Object.getPrototypeOf(holdDir(opened.workspace.runRoot)) as OwnedDir;
  const write = owned.writeFileAtomic;
  const stopped = vi.spyOn(owned, "writeFileAtomic").mockImplementation(function (this: OwnedDir, name, value) {
    write.call(this, name, value);
    if (name !== RUN_FILE) return;
    const file = JSON.parse(value) as WorkspaceRecord;
    if (file.stages[stage.id]?.removalAnchor !== undefined && file.registrations[stage.id] === undefined) {
      handle.provider.dispose();
      throw new Error("stopped after publishing stage ownership");
    }
  });
  try {
    expect(await handle.provider.prepare(handle.run, stage, 1)).toEqual({ ok: false, code: "git-unavailable" });
    stopped.mockRestore();
    const restarted = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(restarted);
    await restarted.release(handle.run, [stage.id]);
    expect(fixture.userGit(fixture.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(2);
    await restarted.release(handle.run, "all");
  } finally {
    stopped.mockRestore();
    await fixture.done();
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
  expect(deferred.calls).toHaveBeenCalledTimes(2);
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

it("drops a pending removal when another folder has taken the stage name", async () => {
  const deferred = await deferRemoval();
  const original = join(deferred.runRoot, "old-stage");
  renameSync(deferred.folder, original);
  mkdirSync(deferred.folder);
  writeFileSync(join(deferred.folder, "keep"), "replacement");
  deferred.unlock();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(deferred.calls).toHaveBeenCalledTimes(1);
  expect(deferred.record().stages[stage.id]?.pendingRemoval).toBeUndefined();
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

it.skipIf(process.platform !== "win32")("applies opaque reparse checks on the first stage attempt and on registration cleanup", async () => {
  const git = gitFixture();
  const handle = git.start();
  providers.push(handle.provider);
  const native = await vi.importActual<typeof import("../../../shared/windows-path-facts.js")>("../../../shared/windows-path-facts.js");
  const pin = vi.mocked(pinWindowsPaths);
  try {
    const { provider, run: ref } = handle;
    expect(await provider.open(ref, ref.projectRoot)).toMatchObject({ ok: true });
    const prepared = await provider.prepare(ref, stage, 1);
    if (!prepared.ok) throw new Error(prepared.code);
    const folder = prepared.workspace.root;
    const record = JSON.parse(readFileSync(join(dirname(folder), RUN_FILE), "utf8")) as WorkspaceRecord;
    const registration = record.registrations[stage.id];
    if (registration === undefined) throw new Error("missing registration");
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "outside");
    const stageOpaque = join(folder, "opaque");
    const adminOpaque = join(registration.admin, "opaque");
    for (const opaque of [stageOpaque, adminOpaque]) {
      mkdirSync(opaque);
      writeFileSync(join(opaque, "keep"), "child");
    }
    let opaquePath = realpathSync.native(stageOpaque);
    pin.mockImplementation((paths, options) => native.pinWindowsPaths(paths, options)
      .map((facts, index) => paths[index] === opaquePath ? { ...facts, reparseTag: 1 } : facts));
    await expect(provider.release(ref, [stage.id])).rejects.toThrow();
    expect(readFileSync(join(stageOpaque, "keep"), "utf8")).toBe("child");
    opaquePath = realpathSync.native(adminOpaque);
    await expect(provider.release(ref, "all")).rejects.toThrow();
    expect(readFileSync(join(adminOpaque, "keep"), "utf8")).toBe("child");
    expect(readFileSync(join(outside, "keep"), "utf8")).toBe("outside");
  } finally {
    pin.mockImplementation(native.pinWindowsPaths);
    await git.done();
  }
});
