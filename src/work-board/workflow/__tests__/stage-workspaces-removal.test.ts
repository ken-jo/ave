import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { pinWindowsPaths } from "../../../shared/windows-path-facts.js";
import { holdDir, type OwnedDir, OwnedFsError } from "../owned-fs.js";
import { createStageRemovalRetry } from "../stage-removal-retry.js";
import type { RunRef } from "../stage-workspace.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { ADMIN_MARK, adminPinOf, JOIN_DIR, RUN_FILE, stageMarkerOf, stagePinOf } from "../workspace-layout.js";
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

it.each([true, false])("leaves a replacement output and its run record during startup discard, legacy: %s", async legacy => {
  const provider = startProvider();
  const opened = await provider.open(run, undefined);
  if (!opened.ok || opened.workspace.kind !== "folder" || opened.workspace.outputDir === undefined) throw new Error("open refused");
  const { runRoot, outputDir } = opened.workspace;
  expect(await provider.prepare(run, stage, 1)).toMatchObject({ ok: true });
  const owned = Object.getPrototypeOf(holdDir(runRoot)) as OwnedDir;
  const remove = owned.remove;
  const blocked = vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, id, reparse, signal, pin) {
    if (this.path === runRoot && name === stage.id) return Promise.reject(busy);
    return remove.call(this, name, id, reparse, signal, pin);
  });

  await expect(provider.release(run, "all")).rejects.toBe(busy);
  blocked.mockRestore();
  provider.dispose();
  renameSync(outputDir, join(base, "original-output"));
  mkdirSync(outputDir);
  const sentinel = join(outputDir, "result");
  writeFileSync(sentinel, "replacement output");
  const recordPath = join(runRoot, RUN_FILE);
  const record = JSON.parse(readFileSync(recordPath, "utf8")) as WorkspaceRecord & { outAnchor?: string; wholeRemoval?: { targets?: unknown } };
  // The replacement is named by a record without creation proof, as in an older run.
  record.outDir = holdDir(outputDir).id;
  delete record.outAnchor;
  if (legacy) delete record.wholeRemoval;
  else if (record.wholeRemoval !== undefined) record.wholeRemoval.targets = {};
  writeFileSync(recordPath, JSON.stringify(record));

  const restarted = createStageWorkspaceProvider({ removable: async () => () => true });
  providers.push(restarted);
  await restarted.sweep([]);
  expect(readFileSync(sentinel, "utf8")).toBe("replacement output");
  expect(existsSync(recordPath)).toBe(true);
});

it("leaves an unpublished integration registration untouched during startup cleanup", async () => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    const opened = await handle.provider.open(handle.run, fixture.repo);
    if (!opened.ok) throw new Error("open refused");
    const root = opened.workspace.runRoot;
    const recordPath = join(root, RUN_FILE);
    const file = JSON.parse(readFileSync(recordPath, "utf8")) as WorkspaceRecord;
    const registration = file.registrations[JOIN_DIR];
    if (registration === undefined) throw new Error("registration missing");
    delete file.registrations[JOIN_DIR];
    unlinkSync(join(dirname(root), adminPinOf(basename(root), JOIN_DIR)));
    writeFileSync(recordPath, JSON.stringify(file));

    const owned = Object.getPrototypeOf(holdDir(root)) as OwnedDir;
    const remove = owned.remove;
    const blocked = vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, id, reparse, signal, pin) {
      if (this.path === root && name === JOIN_DIR) return Promise.reject(busy);
      return remove.call(this, name, id, reparse, signal, pin);
    });
    const unavailable = createStageWorkspaceProvider({ git: {
      ...fixture.git,
      async run(cwd, args, call) {
        const answer = await fixture.git.run(cwd, args, call);
        if (args[0] === "config" && args[1] === "--file") return { ...answer, code: 0, stderr: "", stdout: "extensions.refstorage\nelsewhere\0" };
        return answer;
      },
    } });
    providers.push(unavailable);
    await expect(unavailable.release(handle.run, "all")).rejects.toBe(busy);
    blocked.mockRestore();
    unavailable.dispose();
    handle.provider.dispose();

    // Model an unrelated unpinned registration that currently names the integration folder.
    const admin = join(dirname(registration.admin), "unrelated");
    mkdirSync(admin);
    writeFileSync(join(admin, "gitdir"), `${registration.gitdir}\n`);
    const sentinel = join(admin, "sentinel");
    writeFileSync(sentinel, "unrelated registration");
    const link = join(root, JOIN_DIR, ".git");
    unlinkSync(link);
    writeFileSync(link, `gitdir: ${admin}\n`);
    const restarted = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(restarted);
    await restarted.sweep([], new Map([[handle.run.runId, fixture.repo]]));
    expect(readFileSync(sentinel, "utf8")).toBe("unrelated registration");
    expect(existsSync(recordPath)).toBe(true);
  } finally {
    await fixture.done();
  }
});

function renameMarker(root: string, ref: RunRef): string {
  const marker = stageMarkerOf(ref.runId, stage.id);
  const middle = join(root, "marker-rename");
  renameSync(join(root, marker), middle);
  renameSync(middle, join(root, marker.toUpperCase()));
  return marker.toUpperCase();
}

it.skipIf(process.platform !== "win32")("excludes a case-renamed marker from a folder seal", async () => {
  const provider = startProvider();
  expect(await provider.open(run, undefined)).toMatchObject({ ok: true });
  const prepared = await provider.prepare(run, stage, 1);
  if (!prepared.ok) throw new Error("prepare refused");
  const root = prepared.workspace.root;
  renameMarker(root, run);
  writeFileSync(join(root, "result"), "output");
  expect(await provider.seal(run, stage.id)).toMatchObject({ ok: true });
  const file = JSON.parse(readFileSync(join(dirname(root), RUN_FILE), "utf8")) as WorkspaceRecord;
  expect(file.stages[stage.id]?.manifest?.map(entry => entry.path)).toEqual(["result"]);
  await provider.release(run, [stage.id]);
  expect(existsSync(root)).toBe(false);
});

it.skipIf(process.platform !== "win32").each([false, true])("excludes a Git marker alias from the seal, already committed: %s", async committed => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    expect(await handle.provider.open(handle.run, fixture.repo)).toMatchObject({ ok: true });
    const prepared = await handle.provider.prepare(handle.run, stage, 1);
    if (!prepared.ok) throw new Error("prepare refused");
    const root = prepared.workspace.root;
    const alias = renameMarker(root, handle.run);
    fixture.userGit(root, "add", "--", alias);
    if (committed) {
      fixture.userGit(root, "commit", "-qm", "stage file");
      // The reachable commit still carries the alias, even if HEAD no longer does.
      fixture.userGit(root, "rm", "--cached", "--", alias);
      fixture.userGit(root, "commit", "-qm", "remove stage file");
      expect(await handle.provider.seal(handle.run, stage.id)).toEqual({ ok: false, code: "workspace-unavailable" });
    } else {
      writeFileSync(join(root, "result"), "output");
      expect(await handle.provider.seal(handle.run, stage.id)).toMatchObject({ ok: true });
      expect(fixture.userGit(root, "ls-tree", "--name-only", "HEAD").split("\n")).toEqual(["a.txt", "b.txt", "result"]);
    }
    await handle.provider.release(handle.run, [stage.id]);
    expect(existsSync(root)).toBe(false);
  } finally {
    handle.provider.dispose();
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

describe.each(["before the gitfile", "before admin registration", "after admin registration"] as const)("Git stage creation interrupted %s", window => {
  it.each(["prepare", "release", "stage release", "startup sweep"] as const)("recovers through %s", async action => {
    const fixture = gitFixture();
    const entered = deferred<{ error: unknown } | undefined>();
    const resume = deferred<void>();
    let registration: string | undefined;
    const handle = fixture.start({ git: {
      ...fixture.git,
      async run(cwd, args, call) {
        if (args[0] !== "worktree" || args[1] !== "add" || !args.includes("--detach")) return fixture.git.run(cwd, args, call);
        let result: Awaited<ReturnType<typeof fixture.git.run>> = { code: 1, stdout: "", stderr: "" };
        try {
          if (window !== "before the gitfile") {
            result = await fixture.git.run(cwd, args, call);
            const folder = args.at(-2) as string;
            const admin = readFileSync(join(folder, ".git"), "utf8").trim().slice("gitdir: ".length);
            if (window === "before admin registration") {
              registration = join(fixture.base, "unpublished-admin");
              renameSync(admin, registration);
            } else {
              registration = admin;
            }
          }
        } catch (error) {
          entered.resolve({ error });
          throw error;
        }
        entered.resolve(undefined);
        await resume.promise;
        return result;
      },
    } });
    let preparation: ReturnType<typeof handle.provider.prepare> | undefined;
    try {
      const opened = await handle.provider.open(handle.run, fixture.repo);
      if (!opened.ok) throw new Error("open refused");
      const { runRoot } = opened.workspace;
      const recordPath = join(runRoot, RUN_FILE);
      const record = () => JSON.parse(readFileSync(recordPath, "utf8")) as WorkspaceRecord;
      preparation = handle.provider.prepare(handle.run, stage, 1);
      const failure = await entered.promise;
      if (failure !== undefined) throw failure.error;
      handle.provider.dispose();

      const original = record().stages[stage.id];
      expect(original).toMatchObject({ ready: false, dir: expect.any(String) });
      expect(original?.removalAnchor).toBeUndefined();
      expect(record().registrations[stage.id]).toBeUndefined();
      const folder = join(runRoot, stage.id);
      const restarted = createStageWorkspaceProvider({ git: fixture.git });
      providers.push(restarted);
      if (action === "prepare") {
        expect(await restarted.prepare(handle.run, stage, 2)).toMatchObject({ ok: true, workspace: { root: folder } });
        expect(record().stages[stage.id]).toMatchObject({ ready: true, attempt: 2 });
        expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("one\n");
        expect(fixture.userGit(fixture.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(3);
      }
      if (action === "stage release") {
        await restarted.release(handle.run, [stage.id]);
        expect(existsSync(folder)).toBe(false);
        expect(existsSync(recordPath)).toBe(true);
      }
      if (action === "startup sweep") await restarted.sweep([], new Map([[handle.run.runId, fixture.repo]]));
      else await restarted.release(handle.run, "all");
      expect(existsSync(folder)).toBe(false);
      expect(existsSync(recordPath)).toBe(false);
      expect(fixture.userGit(fixture.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
      if (registration !== undefined) expect(existsSync(registration)).toBe(window === "before admin registration");
    } finally {
      resume.resolve();
      await preparation;
      await fixture.done();
    }
  });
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
    await preparing;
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

it.each(["release", "discard", "startup discard"] as const)("cleans up unchanged persisted workspaces through %s", async action => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    for (const [provider, ref] of [[startProvider(), run], [handle.provider, handle.run]] as const) {
      const opened = await provider.open(ref, ref.projectRoot);
      if (!opened.ok) throw new Error("open refused");
      const prepared = await provider.prepare(ref, stage, 1);
      if (!prepared.ok) throw new Error("prepare refused");
      const { runRoot } = opened.workspace;
      const path = join(runRoot, RUN_FILE);
      const file = JSON.parse(readFileSync(path, "utf8")) as WorkspaceRecord;
      const entry = file.stages[stage.id];
      if (entry === undefined) throw new Error("stage missing");
      // Model a record main wrote: no removal evidence marker, stage pin, stage marker or creation receipt.
      delete file.removalEvidence;
      if (entry.removalAnchor !== undefined) {
        unlinkSync(join(prepared.workspace.root, stageMarkerOf(ref.runId, stage.id)));
        unlinkSync(join(dirname(runRoot), stagePinOf(basename(runRoot), stage.id)));
        delete entry.removalAnchor;
      }
      const name = file.kind === "git" ? JOIN_DIR : "_out";
      const receipt = join(dirname(runRoot), `${basename(runRoot)}.${name}.created`);
      if (existsSync(receipt)) unlinkSync(receipt);
      writeFileSync(path, JSON.stringify(file));
      expect(holdDir(prepared.workspace.root).id).toBe(entry.dir);
      expect(holdDir(join(runRoot, name)).id).toBe(file.kind === "git" ? file.joinDir : file.outDir);
      provider.dispose();

      const next = createStageWorkspaceProvider({ git: fixture.git, removable: async () => () => true });
      providers.push(next);
      const projects = ref.projectRoot === undefined ? new Map() : new Map([[ref.runId, { itemId: ref.itemId, projectRoot: ref.projectRoot }]]);
      if (action === "release") await next.release(ref, "all");
      else if (action === "discard") await next.discard(projects);
      else await next.sweep([], new Map([...projects].map(([id, project]) => [id, project.projectRoot])));
      expect(existsSync(prepared.workspace.root)).toBe(false);
      expect(existsSync(runRoot)).toBe(action === "release" && file.kind === "folder");
      if (file.kind === "git") {
        expect(fixture.userGit(fixture.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
      }
    }
  } finally {
    await fixture.done();
  }
});

it("removes a persisted stage folder by name when its row was stopped before the directory ID was written", async () => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    for (const [provider, ref] of [[startProvider(), run], [handle.provider, handle.run]] as const) {
      const opened = await provider.open(ref, ref.projectRoot);
      if (!opened.ok) throw new Error("open refused");
      const prepared = await provider.prepare(ref, stage, 1);
      if (!prepared.ok) throw new Error("prepare refused");
      const { runRoot } = opened.workspace;
      const path = join(runRoot, RUN_FILE);
      const file = JSON.parse(readFileSync(path, "utf8")) as WorkspaceRecord;
      const entry = file.stages[stage.id];
      if (entry === undefined) throw new Error("stage missing");
      // Model a record main wrote, stopped after making the stage folder and before recording its directory ID.
      delete file.removalEvidence;
      if (entry.removalAnchor !== undefined) {
        unlinkSync(join(prepared.workspace.root, stageMarkerOf(ref.runId, stage.id)));
        unlinkSync(join(dirname(runRoot), stagePinOf(basename(runRoot), stage.id)));
        delete entry.removalAnchor;
      }
      delete entry.dir;
      entry.ready = false;
      delete file.registrations[stage.id];
      writeFileSync(path, JSON.stringify(file));
      provider.dispose();

      const next = createStageWorkspaceProvider({ git: fixture.git, removable: async () => () => true });
      providers.push(next);
      await next.release(ref, [stage.id]);
      expect(existsSync(prepared.workspace.root)).toBe(false);
      expect((JSON.parse(readFileSync(path, "utf8")) as WorkspaceRecord).stages[stage.id]).toBeUndefined();
    }
  } finally {
    await fixture.done();
  }
});

it("retains Git stage ownership when its registration was never published", async () => {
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
    expect(await handle.provider.prepare(handle.run, stage, 1)).toMatchObject({ ok: false });
    stopped.mockRestore();
    const restarted = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(restarted);
    await expect(restarted.release(handle.run, [stage.id])).rejects.toThrow("registration was not published");
    expect(fixture.userGit(fixture.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(3);
    restarted.dispose();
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

it.each([true, false])("acknowledges recovery only after final run removal, with leftover matcher: %s", async matcher => {
  const provider = startProvider();
  const opened = await provider.open(run, undefined);
  if (!opened.ok) throw new Error("open refused");
  const root = opened.workspace.runRoot;
  expect(await provider.prepare(run, stage, 1)).toMatchObject({ ok: true });
  if (matcher) {
    const scratch = join(root, "_ignore-interrupted");
    mkdirSync(scratch);
    writeFileSync(join(scratch, "scratch"), "ignore matcher");
  }
  const owned = Object.getPrototypeOf(holdDir(root)) as OwnedDir;
  const remove = owned.remove;
  const blockStage = vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, id, reparse, signal, pin) {
    if (this.path === root && name === stage.id) return Promise.reject(busy);
    return remove.call(this, name, id, reparse, signal, pin);
  });
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const rmdir = vi.mocked(rmdirSync);
  const ack = vi.fn();
  const recovery = { projects: new Map([[run.runId, { itemId: run.itemId, projectRoot: base }]]), onVerified: ack };
  vi.useFakeTimers();
  await provider.sweep([], undefined, recovery);
  expect(ack).not.toHaveBeenCalled();
  blockStage.mockRestore();
  await vi.advanceTimersByTimeAsync(31_000);
  await provider.release(run, []);
  expect(ack).not.toHaveBeenCalled();
  const retired = join(dirname(root), `${basename(root)}.pin.retired`);
  if (!matcher) rmdir.mockImplementation(path => {
    if ([root, retired].includes(path.toString())) throw busy;
    return fs.rmdirSync(path);
  });
  const swept = provider.sweep([], undefined, recovery);
  await vi.advanceTimersByTimeAsync(1_000);
  await swept;
  provider.dispose();
  if (!matcher) {
    expect(ack).not.toHaveBeenCalled();
    expect(existsSync(root) || existsSync(retired)).toBe(true);
    rmdir.mockImplementation(fs.rmdirSync);
    await startProvider().sweep([], undefined, recovery);
  }
  expect(existsSync(root)).toBe(false);
  expect(existsSync(retired)).toBe(false);
  expect(ack).toHaveBeenCalledTimes(1);
});

it("finishes a provisional run after a stop right after its last stage row was committed", async () => {
  const provider = startProvider();
  const opened = await provider.open(run, undefined);
  if (!opened.ok) throw new Error("open refused");
  const root = opened.workspace.runRoot;
  expect(await provider.prepare(run, stage, 1)).toMatchObject({ ok: true });
  const owned = Object.getPrototypeOf(holdDir(root)) as OwnedDir;
  const remove = owned.remove;
  const stopped = vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, id, reparse, signal, pin) {
    // The first removal after the stage row is gone from the record.
    if (name === stagePinOf(basename(root), stage.id)) return Promise.reject(new Error("stopped after the stage row commit"));
    return remove.call(this, name, id, reparse, signal, pin);
  });
  const ack = vi.fn();
  const recovery = { projects: new Map([[run.runId, { itemId: run.itemId, projectRoot: base }]]), onVerified: ack };
  await provider.sweep([], undefined, recovery);
  stopped.mockRestore();
  provider.dispose();
  const record = JSON.parse(readFileSync(join(root, RUN_FILE), "utf8")) as WorkspaceRecord;
  expect(record.stages[stage.id]).toBeUndefined();
  expect(existsSync(join(root, `_remove-${stage.id}.json`))).toBe(true);
  expect(ack).not.toHaveBeenCalled();

  await startProvider().sweep([], undefined, recovery);
  expect(existsSync(root)).toBe(false);
  expect(ack).toHaveBeenCalledTimes(1);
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

it.skipIf(process.platform !== "win32")("applies opaque reparse checks when releasing an interrupted unpinned Git stage", async () => {
  const git = gitFixture();
  const handle = git.start();
  providers.push(handle.provider);
  const native = await vi.importActual<typeof import("../../../shared/windows-path-facts.js")>("../../../shared/windows-path-facts.js");
  const pin = vi.mocked(pinWindowsPaths);
  try {
    const { provider, run: ref } = handle;
    const opened = await provider.open(ref, ref.projectRoot);
    if (!opened.ok) throw new Error("open refused");
    const prepared = await provider.prepare(ref, stage, 1);
    if (!prepared.ok) throw new Error(prepared.code);
    const { runRoot } = opened.workspace;
    const folder = prepared.workspace.root;
    const path = join(runRoot, RUN_FILE);
    const file = JSON.parse(readFileSync(path, "utf8")) as WorkspaceRecord;
    const entry = file.stages[stage.id];
    if (entry === undefined) throw new Error("stage missing");
    // Model creation stopped before the stage pin and registration were recorded.
    unlinkSync(join(folder, stageMarkerOf(ref.runId, stage.id)));
    unlinkSync(join(dirname(runRoot), stagePinOf(basename(runRoot), stage.id)));
    delete entry.removalAnchor;
    entry.ready = false;
    delete file.registrations[stage.id];
    writeFileSync(path, JSON.stringify(file));
    provider.dispose();
    const next = createStageWorkspaceProvider({ git: git.git });
    providers.push(next);
    const opaque = join(folder, "opaque");
    mkdirSync(opaque);
    writeFileSync(join(opaque, "keep"), "child");
    const opaquePath = realpathSync.native(opaque);
    pin.mockImplementation((paths, options) => native.pinWindowsPaths(paths, options)
      .map((facts, index) => paths[index] === opaquePath ? { ...facts, reparseTag: 1 } : facts));
    await expect(next.release(ref, [stage.id])).rejects.toThrow();
    expect(readFileSync(join(opaque, "keep"), "utf8")).toBe("child");
  } finally {
    pin.mockImplementation(native.pinWindowsPaths);
    await git.done();
  }
});
