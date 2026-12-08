import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { aveHome } from "../../../shared/ave-home.js";
import type { HostGit } from "../host-git.js";
import { holdDir, type OwnedDir } from "../owned-fs.js";
import { createStageRemovalRetry } from "../stage-removal-retry.js";
import type { RunRef } from "../stage-workspace.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { JOIN_DIR, RUN_FILE, runRootOf } from "../workspace-layout.js";
import { isWorkspaceRecord, type WorkspaceRecord } from "../workspace-record.js";
import { removeTree, stageOf } from "./stage-fixtures.js";
import { gitFixture } from "./stage-git-fixture.js";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, rmdirSync: vi.fn(fs.rmdirSync), unlinkSync: vi.fn(fs.unlinkSync) };
});

let base: string;
const providers: ReturnType<typeof createStageWorkspaceProvider>[] = [];
const run: RunRef = { runId: "deferred-removal", runKey: "key", itemId: 1 };
const stage = stageOf("stage");
const busy = Object.assign(new Error("folder is busy"), { code: "EBUSY" });
const stopped = () => new Error("host stopped");

/** The host file system every case runs on. `crash` stops it at the first run-record write it matches: that write and every later write,
 * removal, unlink, rmdir and Git call fail. `busy` fails a removal as a file another process holds open would. */
const host = {
  crash: undefined as ((file: WorkspaceRecord) => boolean) | undefined,
  dead: false,
  busy: undefined as ((dir: string, name: string) => boolean) | undefined,
  removed: undefined as ((dir: OwnedDir, name: string) => void) | undefined,
};

/** Checked at every run-record write and removal of every case: the record written parses; the watched stage holds nothing but what the
 * case put there; a retry, which only a timer runs, takes a stage with a recorded registration only after reading that registration. */
const probe = { stage: undefined as string | undefined, made: new Set<string>(), retrying: false, guarded: false, writes: 0, violations: [] as string[] };

function watchStage(folder: string): void {
  probe.stage = folder;
  probe.made = new Set(readdirSync(folder));
}

function checkStage(at: string): void {
  if (probe.stage === undefined || !existsSync(probe.stage)) return;
  for (const name of readdirSync(probe.stage)) if (!probe.made.has(name)) probe.violations.push(`${at}: the stage holds ${name}`);
}

function observeWrite(value: string): void {
  probe.writes++;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { parsed = undefined; }
  if (!isWorkspaceRecord(parsed)) probe.violations.push(`a run record that does not parse: ${value}`);
  checkStage("record write");
}

function observeRemove(dir: OwnedDir, name: string): void {
  checkStage("removal");
  if (name !== stage.id || !probe.retrying) return;
  const path = join(dir.path, RUN_FILE);
  const file = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as WorkspaceRecord : undefined;
  if (file?.registrations[stage.id] !== undefined && !probe.guarded) probe.violations.push("a retry removed the stage before reading its registration");
  probe.guarded = false;
}

/** Runs the timers, where every retry runs. */
async function tick(ms: number): Promise<void> {
  probe.retrying = true;
  probe.guarded = false;
  try {
    await vi.advanceTimersByTimeAsync(ms);
  } finally {
    probe.retrying = false;
  }
}

withSourceHostResources();

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "stage-removal-"));
  vi.stubEnv("AVE_HOME", base);
  Object.assign(host, { crash: undefined, dead: false, busy: undefined, removed: undefined });
  Object.assign(probe, { stage: undefined, made: new Set(), retrying: false, guarded: false, writes: 0, violations: [] });
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const owned = Object.getPrototypeOf(holdDir(base)) as OwnedDir;
  const { writeFileAtomic: write, remove, readFile: read } = owned;
  vi.spyOn(owned, "writeFileAtomic").mockImplementation(function (this: OwnedDir, name, value) {
    if (name === RUN_FILE) {
      observeWrite(String(value));
      if (!host.dead && host.crash?.(JSON.parse(String(value)) as WorkspaceRecord) === true) host.dead = true;
    }
    if (host.dead) throw stopped();
    return write.call(this, name, value);
  });
  vi.spyOn(owned, "remove").mockImplementation(async function (this: OwnedDir, ...args) {
    if (host.dead) throw stopped();
    observeRemove(this, args[0]);
    if (host.busy?.(this.path, args[0]) === true) throw busy;
    await remove.apply(this, args);
    host.removed?.(this, args[0]);
  });
  vi.spyOn(owned, "readFile").mockImplementation(function (this: OwnedDir, name) {
    if (name === "gitdir") probe.guarded = true;
    return read.call(this, name);
  });
  vi.mocked(unlinkSync).mockImplementation(path => { if (host.dead) throw stopped(); fs.unlinkSync(path); });
  vi.mocked(rmdirSync).mockImplementation(path => { if (host.dead) throw stopped(); fs.rmdirSync(path); });
});

afterEach(() => {
  for (const provider of providers.splice(0)) provider.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTree(base);
  expect(probe.violations).toEqual([]);
});

function startProvider() {
  const provider = createStageWorkspaceProvider();
  providers.push(provider);
  return provider;
}

/** Prepares the stage, puts a result in it, and lets its release fail busy; `edit` changes the ready row's record before the release. */
async function deferRemoval({ provider, run: ref } = { provider: startProvider(), run }, edit?: (file: WorkspaceRecord) => void) {
  expect(await provider.open(ref, ref.projectRoot)).toMatchObject({ ok: true });
  const prepared = await provider.prepare(ref, stage, 1);
  if (!prepared.ok) throw new Error(`prepare refused: ${prepared.code}`);
  const folder = prepared.workspace.root;
  const runRoot = dirname(folder);
  writeFileSync(join(folder, "result"), "stage output");
  watchStage(folder);
  const record = () => JSON.parse(readFileSync(join(runRoot, RUN_FILE), "utf8")) as WorkspaceRecord;
  if (edit !== undefined) {
    const file = record();
    edit(file);
    writeFileSync(join(runRoot, RUN_FILE), JSON.stringify(file));
  }
  const dir = record().stages[stage.id]?.dir;
  let locked = true;
  const calls = vi.fn<(name: string) => void>();
  host.busy = (path, name) => {
    if (path !== runRoot || name !== stage.id) return false;
    calls(name);
    return locked;
  };
  vi.useFakeTimers();
  await expect(provider.release(ref, [stage.id])).rejects.toBe(busy);
  expect(record().stages[stage.id]).toMatchObject({ ready: false, dir, pendingRemoval: { repo: true } });
  return { provider, folder, runRoot, dir, calls, record, unlock: () => { locked = false; } };
}

it("backs off from 30 seconds to one hour, debounces bursts for three seconds and stops after eight attempts", async () => {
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
  for (const [index, delay] of [120, 240, 480, 960, 1920, 3600].entries()) {
    await vi.advanceTimersByTimeAsync(delay * 1000 - 1);
    expect(first).toHaveBeenCalledTimes(index + 2);
    await vi.advanceTimersByTimeAsync(1);
    expect(first).toHaveBeenCalledTimes(index + 3);
  }
  expect(vi.getTimerCount()).toBe(0);
  retry.schedule("first", first);
  retry.schedule("second", second);
  await vi.advanceTimersByTimeAsync(7_200_000);
  expect(first).toHaveBeenCalledTimes(8);
  expect(second).toHaveBeenCalledTimes(1);
  retry.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["keep", "drop"] as const)("stops the original %s release at the busy stage until explicitly requested again", async output => {
  const provider = createStageWorkspaceProvider({ removable: async () => () => true });
  providers.push(provider);
  expect(await provider.open(run, undefined)).toMatchObject({ ok: true });
  const first = await provider.prepare(run, stage, 1);
  const second = await provider.prepare(run, stageOf("second"), 1);
  if (!first.ok || !second.ok) throw new Error("prepare refused");
  const root = dirname(first.workspace.root);
  let locked = true;
  host.busy = (path, name) => path === root && name === stage.id && locked;
  vi.useFakeTimers();
  await expect(output === "keep" ? provider.release(run, "all") : provider.discard(new Map())).rejects.toBe(busy);
  expect(existsSync(second.workspace.root)).toBe(true);
  locked = false;
  await tick(30_000);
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
    let locked = true;
    host.busy = (path, name) => path === root && name === stage.id && locked;
    const retry = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(retry);
    handle.provider = retry;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await expect(retry.release(ref, "all")).rejects.toBe(busy);
    locked = false;
    await tick(30_000);
    vi.useRealTimers();
    await retry.release(ref, []);
    expect(existsSync(join(root, stage.id))).toBe(false);
    expect(readFileSync(sentinel, "utf8")).toBe("keep this registration");
    expect(existsSync(folder)).toBe(true);
    expect(record().registrations[second.id]).toBeUndefined();
    expect(record().stages[second.id]).toMatchObject({ ready: false });
  } finally {
    vi.useRealTimers();
    resume.resolve();
    await preparing?.catch(() => undefined);
    await fixture.done();
  }
});

it("retains a locked stage and clears its entry after retrying by its directory ID", async () => {
  const pending = await deferRemoval();
  expect(await pending.provider.prepare(run, stage, 2)).toEqual({ ok: false, code: "workspace-unavailable" });
  await tick(30_000);
  expect(pending.calls).toHaveBeenCalledTimes(3);
  expect(pending.record().stages[stage.id]).toMatchObject({ dir: pending.dir, pendingRemoval: { repo: true } });
  pending.unlock();
  await tick(60_000);
  expect(pending.calls).toHaveBeenCalledTimes(4);
  expect(existsSync(pending.folder)).toBe(false);
  expect(pending.record().stages[stage.id]).toBeUndefined();
});

it("picks up pending removal on construction after the old provider is disposed", async () => {
  const pending = await deferRemoval();
  pending.provider.dispose();
  pending.unlock();
  await tick(120_000);
  expect(pending.calls).toHaveBeenCalledTimes(1);
  expect(existsSync(pending.folder)).toBe(true);
  startProvider();
  await tick(30_000);
  expect(pending.calls).toHaveBeenCalledTimes(2);
  expect(pending.record().stages[stage.id]).toBeUndefined();
  expect(existsSync(pending.folder)).toBe(false);
});

it("leaves a pending removal in place when another folder has taken the stage name", async () => {
  const pending = await deferRemoval();
  const original = join(pending.runRoot, "old-stage");
  renameSync(pending.folder, original);
  mkdirSync(pending.folder);
  writeFileSync(join(pending.folder, "keep"), "replacement");
  probe.stage = undefined;
  pending.unlock();
  await tick(30_000);
  expect(pending.calls).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  expect(pending.record().stages[stage.id]).toMatchObject({ dir: pending.dir, pendingRemoval: { repo: true } });
  expect(readFileSync(join(pending.folder, "keep"), "utf8")).toBe("replacement");
  expect(await pending.provider.prepare(run, stage, 2)).toEqual({ ok: false, code: "workspace-unavailable" });
  expect(existsSync(original)).toBe(true);
});

it("unlinks a nested directory link without removing anything from its target", async () => {
  const parent = join(base, "real-parent");
  const alias = join(base, "alias");
  const link = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(join(parent, "home"), { recursive: true });
  symlinkSync(parent, alias, link);
  vi.stubEnv("AVE_HOME", join(alias, "home"));
  const pending = await deferRemoval();
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "outside");
  symlinkSync(outside, join(pending.folder, "link"), link);
  probe.made.add("link");
  pending.unlock();
  await tick(30_000);
  expect(pending.calls).toHaveBeenCalledTimes(2);
  expect(existsSync(pending.folder)).toBe(false);
  expect(readFileSync(join(outside, "keep"), "utf8")).toBe("outside");
});

it("finishes removing the Git registration after the stage folder goes", async () => {
  const git = gitFixture();
  const handle = git.start();
  providers.push(handle.provider);
  try {
    const pending = await deferRemoval(handle);
    const registration = pending.record().registrations[stage.id];
    if (registration === undefined) throw new Error("missing worktree registration");
    expect(existsSync(registration.admin)).toBe(true);
    pending.unlock();
    handle.provider.dispose();
    const restarted = createStageWorkspaceProvider({ git: git.git });
    providers.push(restarted);
    handle.provider = restarted;
    // A call that names the project queues the Git run's retry.
    await restarted.release(handle.run, []);
    await tick(30_000);
    // Wait behind the timer's filesystem work in the same run queue.
    await restarted.release(handle.run, []);
    expect(existsSync(pending.folder)).toBe(false);
    expect(existsSync(registration.admin)).toBe(false);
    expect(pending.record().registrations[stage.id]).toBeUndefined();
    expect(pending.record().stages[stage.id]).toBeUndefined();
  } finally {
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

const gitStopping = (git: HostGit): HostGit => ({ ...git, run: (cwd, args, call) => host.dead ? Promise.reject(stopped()) : git.run(cwd, args, call) });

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
    host.crash = windows[window].crash;
    const ref = fixture === undefined ? run : { ...run, projectRoot: fixture.repo };
    const provider = createStageWorkspaceProvider({ git: fixture === undefined ? undefined : gitStopping(fixture.git) });
    const opened = await provider.open(ref, ref.projectRoot).catch(() => undefined);
    const runRoot = runRootOf(aveHome(), projectKey(ref.projectRoot), ref.itemId, ref.runId);
    if (opened?.ok === true) await provider.prepare(ref, stage, 1).catch(() => undefined);
    provider.dispose();
    const crashed = host.dead;
    Object.assign(host, { crash: undefined, dead: false });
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
      expect(crashed).toBe(true);
    }
    expect(existsSync(recordPath)).toBe(true);
    const folder = join(runRoot, stage.id);
    if (existsSync(folder)) watchStage(folder);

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
    expect(probe.writes).toBeGreaterThan(0);
  } finally {
    await fixture?.done();
  }
});

it.each(["release", "discard", "startup sweep"] as const)("keeps a busy LFS stage's deferred row readable through a restart and finishes it by %s", async entry => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    // The ready row main records for a Git stage whose checkout holds LFS pointer files.
    const pending = await deferRemoval(handle, file => {
      const row = file.stages[stage.id];
      if (row === undefined) throw new Error("stage missing");
      row.gitLfsPointerFiles = true;
    });
    expect(isWorkspaceRecord(pending.record())).toBe(true);
    const registration = pending.record().registrations[stage.id];
    if (registration === undefined) throw new Error("registration missing");
    handle.provider.dispose();
    pending.unlock();
    vi.useRealTimers();
    const next = createStageWorkspaceProvider({ git: fixture.git, removable: async () => () => true });
    providers.push(next);
    handle.provider = next;
    const projects = new Map([[handle.run.runId, { itemId: handle.run.itemId, projectRoot: fixture.repo }]]);
    if (entry === "release") await next.release(handle.run, "all");
    else if (entry === "discard") await next.discard(projects);
    else await next.sweep([], new Map([[handle.run.runId, fixture.repo]]));
    expect(existsSync(pending.folder)).toBe(false);
    expect(existsSync(registration.admin)).toBe(false);
    expect(fixture.userGit(fixture.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    await fixture.done();
  }
});

it.each(["folder", "git"] as const)("adds nothing a %s seal can take when a busy removal stops before its row is written", async kind => {
  const fixture = kind === "git" ? gitFixture() : undefined;
  try {
    const ref = fixture === undefined ? run : { ...run, projectRoot: fixture.repo };
    const provider = createStageWorkspaceProvider({ git: fixture?.git });
    providers.push(provider);
    expect(await provider.open(ref, ref.projectRoot)).toMatchObject({ ok: true });
    const prepared = await provider.prepare(ref, stage, 1);
    if (!prepared.ok) throw new Error(`prepare refused: ${prepared.code}`);
    const folder = prepared.workspace.root;
    writeFileSync(join(folder, "result"), "stage output");
    watchStage(folder);
    const made = readdirSync(folder).sort();
    host.busy = (path, name) => path === dirname(folder) && name === stage.id;
    host.crash = file => file.stages[stage.id]?.pendingRemoval !== undefined;
    await expect(provider.release(ref, [stage.id])).rejects.toThrow();
    expect(host.dead).toBe(true);
    provider.dispose();
    Object.assign(host, { busy: undefined, crash: undefined, dead: false });
    expect(readdirSync(folder).sort()).toEqual(made);

    const next = createStageWorkspaceProvider({ git: fixture?.git });
    providers.push(next);
    const sealed = await next.seal(ref, stage.id);
    if (!sealed.ok) throw new Error(`seal refused: ${sealed.code}`);
    const record = JSON.parse(readFileSync(join(dirname(folder), RUN_FILE), "utf8")) as WorkspaceRecord;
    const taken = fixture !== undefined && sealed.sealCommit !== undefined
      ? fixture.userGit(folder, "ls-tree", "-r", "--name-only", sealed.sealCommit).split("\n").filter(Boolean)
      : (record.stages[stage.id]?.manifest ?? []).map(item => item.path);
    expect(taken).toContain("result");
    for (const path of taken) expect(made).toContain(path.split("/")[0]);
  } finally {
    await fixture?.done();
  }
});

it.each(["a Git run no call names", "an unreadable record", "a stage that stays busy"] as const)("stops retrying %s", async state => {
  const fixture = state === "a Git run no call names" ? gitFixture() : undefined;
  const handle = fixture?.start();
  try {
    const pending = await deferRemoval(handle);
    if (handle !== undefined && fixture !== undefined) {
      handle.provider.dispose();
      handle.provider = createStageWorkspaceProvider({ git: fixture.git });
      providers.push(handle.provider);
    }
    if (state === "an unreadable record") writeFileSync(join(pending.runRoot, RUN_FILE), "{}");
    if (state !== "a stage that stays busy") pending.unlock();
    await tick(24 * 60 * 60 * 1_000);
    expect(pending.calls).toHaveBeenCalledTimes(state === "a stage that stays busy" ? 9 : 1);
    expect(vi.getTimerCount()).toBe(0);
    expect(existsSync(pending.folder)).toBe(true);
  } finally {
    vi.useRealTimers();
    await fixture?.done();
  }
});

it("leaves the stage's files when its registration changed on disk before the retry", async () => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    const pending = await deferRemoval(handle);
    const registration = pending.record().registrations[stage.id];
    if (registration === undefined) throw new Error("registration missing");
    const gitdir = join(registration.admin, "gitdir");
    const moved = `${join(base, "elsewhere", ".git")}\n`;
    writeFileSync(gitdir, moved);
    pending.unlock();
    await tick(30_000);
    vi.useRealTimers();
    // Wait behind the timer's Git work in the same run queue.
    await handle.provider.release(handle.run, []);
    expect(readFileSync(join(pending.folder, "result"), "utf8")).toBe("stage output");
    expect(readFileSync(gitdir, "utf8")).toBe(moved);
    expect(pending.record().registrations[stage.id]).toEqual(registration);
    expect(pending.record().stages[stage.id]).toMatchObject({ dir: pending.dir, pendingRemoval: { repo: true } });
  } finally {
    vi.useRealTimers();
    await fixture.done();
  }
});

it.each(["stage release", "integration release", "retry", "stale-stage prepare"] as const)("commits no run record change after disposal during the %s removal", async action => {
  const fixture = action === "integration release" ? gitFixture() : undefined;
  try {
    const pending = action === "retry" || action === "stale-stage prepare" ? await deferRemoval() : undefined;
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
    host.busy = undefined;
    host.removed = (dir, name) => {
      if (dir.path !== runRoot || name !== target) return;
      reached = true;
      provider.dispose();
    };
    if (action === "retry") await tick(30_000);
    else if (action === "stale-stage prepare") expect(await provider.prepare(run, stage, 2)).toEqual({ ok: false, code: "workspace-unavailable" });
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
    await tick(30_000);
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
  pending.unlock();
  const prepared = await pending.provider.prepare(run, stage, 2);
  if (!prepared.ok) throw new Error(prepared.code);
  expect(pending.record().stages[stage.id]).toMatchObject({ ready: true, attempt: 2 });
  expect(pending.record().stages[stage.id]?.pendingRemoval).toBeUndefined();
  writeFileSync(join(prepared.workspace.root, "result"), "new attempt");
  watchStage(prepared.workspace.root);
  await tick(30_000);
  expect(readFileSync(join(prepared.workspace.root, "result"), "utf8")).toBe("new attempt");
  pending.provider.dispose();
  const restarted = startProvider();
  await restarted.release(run, "all");
  expect(existsSync(prepared.workspace.root)).toBe(false);
});
