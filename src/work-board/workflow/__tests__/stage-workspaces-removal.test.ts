import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { holdDir, type OwnedDir } from "../owned-fs.js";
import type { RunRef } from "../stage-workspace.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { JOIN_DIR, RUN_FILE } from "../workspace-layout.js";
import { isWorkspaceRecord, type WorkspaceRecord } from "../workspace-record.js";
import { removeTree, stageOf } from "./stage-fixtures.js";
import { gitFixture } from "./stage-git-fixture.js";

let base: string;
const providers: ReturnType<typeof createStageWorkspaceProvider>[] = [];
const run: RunRef = { runId: "disposed-removal", runKey: "key", itemId: 1 };
const stage = stageOf("stage");
const busy = Object.assign(new Error("folder is busy"), { code: "EBUSY" });

/** `busy` fails a removal as a file another process holds open would; `removed` sees each removal that succeeded. Every run record
 * written is kept in `unreadable` when the record validator rejects it. */
const host = {
  busy: undefined as ((dir: OwnedDir, name: string) => boolean) | undefined,
  removed: undefined as ((dir: OwnedDir, name: string) => void) | undefined,
  unreadable: [] as string[],
};

withSourceHostResources();

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "stage-removal-"));
  vi.stubEnv("AVE_HOME", base);
  Object.assign(host, { busy: undefined, removed: undefined, unreadable: [] });
  const owned = Object.getPrototypeOf(holdDir(base)) as OwnedDir;
  const { writeFileAtomic: write, remove } = owned;
  vi.spyOn(owned, "writeFileAtomic").mockImplementation(function (this: OwnedDir, name, value) {
    let parsed: unknown;
    try { parsed = JSON.parse(String(value)); } catch { parsed = undefined; }
    if (name === RUN_FILE && !isWorkspaceRecord(parsed)) host.unreadable.push(String(value));
    return write.call(this, name, value);
  });
  vi.spyOn(owned, "remove").mockImplementation(async function (this: OwnedDir, ...args) {
    if (host.busy?.(this, args[0]) === true) throw busy;
    await remove.apply(this, args);
    host.removed?.(this, args[0]);
  });
});

afterEach(() => {
  for (const provider of providers.splice(0)) provider.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTree(base);
});

it.each(["stage release", "integration release", "stale-stage prepare"] as const)("commits no run record change after disposal during the %s removal", async action => {
  const fixture = action === "integration release" ? gitFixture() : undefined;
  try {
    const provider = createStageWorkspaceProvider({ git: fixture?.git });
    providers.push(provider);
    const ref = fixture === undefined ? run : { ...run, projectRoot: fixture.repo };
    const opened = await provider.open(ref, ref.projectRoot);
    if (!opened.ok) throw new Error("open refused");
    const { runRoot } = opened.workspace;
    expect(await provider.prepare(ref, stage, 1)).toMatchObject({ ok: true });
    // A whole-run release takes the stage first; only the integration folder's removal is followed by disposal.
    if (action === "integration release") await provider.release(ref, [stage.id]);
    const recordPath = join(runRoot, RUN_FILE);
    if (action === "stale-stage prepare") {
      // A row main left not ready, as a stop while the folder was made does: the next prepare removes the folder first.
      const file = JSON.parse(readFileSync(recordPath, "utf8")) as WorkspaceRecord;
      const row = file.stages[stage.id];
      if (row === undefined) throw new Error("stage missing");
      row.ready = false;
      writeFileSync(recordPath, JSON.stringify(file));
    }
    const before = readFileSync(recordPath, "utf8");
    const target = action === "integration release" ? JOIN_DIR : stage.id;
    let reached = false;
    host.removed = (dir, name) => {
      if (dir.path !== runRoot || name !== target) return;
      reached = true;
      provider.dispose();
    };
    if (action === "stale-stage prepare") expect(await provider.prepare(ref, stage, 2)).toEqual({ ok: false, code: "workspace-unavailable" });
    else await expect(provider.release(ref, action === "stage release" ? [stage.id] : "all")).rejects.toThrow();
    expect(reached).toBe(true);
    expect(existsSync(join(runRoot, target))).toBe(false);
    expect(readFileSync(recordPath, "utf8")).toBe(before);
  } finally {
    await fixture?.done();
  }
});

it.each(["disposal", "a busy registration folder"] as const)("keeps a released LFS stage's record readable when %s stops its registration removal", async stop => {
  const fixture = gitFixture();
  const handle = fixture.start();
  try {
    const opened = await handle.provider.open(handle.run, fixture.repo);
    if (!opened.ok) throw new Error("open refused");
    const prepared = await handle.provider.prepare(handle.run, stage, 1);
    if (!prepared.ok) throw new Error(`prepare refused: ${prepared.code}`);
    const recordPath = join(opened.workspace.runRoot, RUN_FILE);
    // The ready row main records for a Git stage whose checkout holds LFS pointer files.
    const file = JSON.parse(readFileSync(recordPath, "utf8")) as WorkspaceRecord;
    const row = file.stages[stage.id];
    const registration = file.registrations[stage.id];
    if (row === undefined || registration === undefined) throw new Error("stage or registration missing");
    row.gitLfsPointerFiles = true;
    writeFileSync(recordPath, JSON.stringify(file));
    expect(isWorkspaceRecord(JSON.parse(readFileSync(recordPath, "utf8")))).toBe(true);
    const admin = basename(registration.admin);
    const worktrees = dirname(registration.admin);
    const atRegistration = (dir: OwnedDir, name: string) => dir.path === worktrees && name === admin;
    if (stop === "disposal") host.removed = (dir, name) => { if (atRegistration(dir, name)) handle.provider.dispose?.(); };
    else host.busy = atRegistration;

    await expect(handle.provider.release(handle.run, [stage.id])).rejects.toThrow();
    expect(existsSync(prepared.workspace.root)).toBe(false);
    expect(host.unreadable).toEqual([]);
    expect(isWorkspaceRecord(JSON.parse(readFileSync(recordPath, "utf8")))).toBe(true);

    Object.assign(host, { busy: undefined, removed: undefined });
    const next = createStageWorkspaceProvider({ git: fixture.git });
    providers.push(next);
    handle.provider = next;
    await next.release(handle.run, "all");
    expect(existsSync(registration.admin)).toBe(false);
    expect(existsSync(opened.workspace.runRoot)).toBe(false);
    expect(fixture.userGit(fixture.repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
  } finally {
    await fixture.done();
  }
});
