import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { holdDir, type OwnedDir } from "../owned-fs.js";
import { createStageRemovalRetry } from "../stage-removal-retry.js";
import type { RunRef } from "../stage-workspace.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { RUN_FILE } from "../workspace-layout.js";
import type { WorkspaceRecord } from "../workspace-record.js";
import { removeTree, stageOf } from "./stage-fixtures.js";
import { gitFixture } from "./stage-git-fixture.js";

withSourceHostResources();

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
  vi.spyOn(owned, "remove").mockImplementation(function (this: OwnedDir, name, identity, reparse) {
    if (this.path === runRoot && name === stage.id) {
      calls(name, identity);
      if (locked) return Promise.reject(busy);
    }
    return remove.call(this, name, identity, reparse);
  });
  vi.useFakeTimers();
  await expect(provider.release(ref, [stage.id])).rejects.toBe(busy);
  const identity = dir.entryId(stage.id);
  const record = () => JSON.parse(readFileSync(join(runRoot, RUN_FILE), "utf8")) as WorkspaceRecord;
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
    await vi.advanceTimersByTimeAsync(30_000);
    // Wait behind the timer's filesystem work in the same run queue.
    await handle.provider.release(handle.run, []);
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
