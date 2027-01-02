/** The stage scheduler on the parts boot chooses (`workflowEngineExtensions`): run state is the board store's run file. */
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { expect, it, type MockInstance, vi } from "vitest";
import { aveHome } from "../../shared/ave-home.js";
import { workflowEngineExtensions } from "../../boot/steps/workflow-engine-extensions.js";
import { endUnattendedStage, inheritUnattendedStage, unattendedStageOf } from "../../permissions/unattended-lane-registry.js";
import { DENY_ALL_TOOL_SCOPE, exactToolScope } from "../../engine/subagent-runner.js";
import type { StageEnvelope, TemplateStage } from "../../shared/workflow-template-types.js";
import type { RemovedRun } from "../workflow-run-store.js";
import { emptyStageEnvelope, runScopePermissions, setPath, stageOf } from "../../work-board/workflow/__tests__/stage-fixtures.js";
import type { StageWorkspaceProvider } from "../../work-board/workflow/stage-workspace.js";
import { gitFixture } from "../../work-board/workflow/__tests__/stage-git-fixture.js";
import { stageRunHarness, unavailableOutputAdapter } from "../../work-board/workflow/__tests__/stage-run-harness.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import * as shellPolicy from "../../permissions/os-sandbox.js";
import { caseFoldForMatch, foldCanonicalPathSeparators, resolvePathForPolicy } from "../../permissions/sensitive-paths.js";
import { createToolEffectResolver, type ToolEffectResolver } from "../../permissions/tool-effect-evidence.js";
import { buildHostShellExecutionPlan } from "../../permissions/host-shell-execution-plan.js";
import { projectWorkflowRun } from "../../work-board/workflow/run-read-projection.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { boardParentToolRegistry } from "../../work-board/__tests__/board-test-fixtures.js";
import { RUN_FILE } from "../../work-board/workflow/workspace-layout.js";

/** The project root a discard was given for each run. */
const rootsOf = (projects: ReadonlyMap<string, { projectRoot: string }>): Map<string, string> => new Map([...projects].map(([runId, named]) => [runId, named.projectRoot]));
const auto = (id: string, inputs: string[] = []) => stageOf(id, { inputs, gate: { type: "auto", pass: { kind: "stage_ok" } } });
const readEnvelope: StageEnvelope = {
  tools: ["read_file"], readRoots: [], writePaths: [], commands: [], network: [],
  mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [],
  outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 },
};

it("refuses a stage without an envelope in a mixed schedule before spawn", async () => {
  const h = await stageRunHarness({
    script: () => ({ summary: "started" }),
    wiring: (store, harness) => ({
      ...workflowEngineExtensions(store, harness.templates, runScopePermissions(), unavailableOutputAdapter),
      workspace: harness.workspace, workspaceBinding: undefined,
      unattendedAllowed: () => ({ ok: true }),
    }),
  });
  await h.runThenEnd(async () => {
    const readOnly = await h.confirm([auto("a")]);
    const { id: attachmentId, source } = await h.attach(readOnly);
    const version = await h.confirm([auto("a"), { ...auto("b", ["a"]), toolScope: "all" }], { id: readOnly.templateId });
    const pin = h.pinOf(version);
    // The normal attach guard still refuses these versions. Exercise the independent spawn guard.
    setPath(join(h.dir, "templates.json"), ["templates", 0, "scheduleAttachments", 0], {
      ...await h.templates.getAttachment(attachmentId), ...pin,
    });
    const id = await h.addItem(version);
    await h.start(id, { ...source, pin });
    expect.soft(h.children).toHaveLength(0);
    expect((await h.item(id)).stageRuns[0]).toMatchObject({
      stageId: "a", status: "failed", blocked: { code: "envelope-missing" },
    });
  });
});

it.each([{ tools: [] }, { tools: ["read_file"] }])("enforces the proof-free schedule envelope for tools $tools", async ({ tools }) => {
  const plan = vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockImplementation(() => {
    throw new Error("Proof must not be consulted");
  });
  const { h, manager } = await isolationHarness();
  manager.setMode("allow");
  const declared = join(h.dir, "reference");
  const outside = join(h.dir, "outside");
  try {
    await h.runThenEnd(async () => {
      mkdirSync(declared);
      const envelope = { ...readEnvelope, tools, readRoots: [declared] };
      const { itemId, source } = await pinIsolationSchedule(h, { ...auto("a"), envelope });
      const run = h.start(itemId, source);
      const [child] = await h.untilLive(1);
      const sessionId = child.sessionId;
      const check = (target: string, name = "read_file", runtimePath = resolvePathForPolicy(target)) => {
        const path = { lexical: target, canonical: caseFoldForMatch(foldCanonicalPathSeparators(runtimePath)), runtimePath, effect: "read" as const };
        return manager.checkDetailed(name, "builtin", "read", undefined, {
          sessionId, reportUnattendedDenials: false, paths: [path],
        });
      };
      const inWorkspace = join(child.input.projectRoot ?? "", "input.txt");
      const permitted = tools.length ? "allow" : "deny";
      expect.soft(child.input.toolScope).toEqual(tools.length ? exactToolScope(tools) : DENY_ALL_TOOL_SCOPE);
      expect.soft(check(inWorkspace)).toMatchObject({ decision: permitted });
      expect.soft(check(join(declared, "input.txt"))).toMatchObject({ decision: permitted });
      expect.soft(check(join(outside, "input.txt"))).toMatchObject({ decision: "deny", reasonCode: "outside-envelope" });
      if (process.platform !== "win32") {
        mkdirSync(outside);
        const outsideFile = join(outside, "linked.txt");
        const outsideLink = join(dirname(inWorkspace), "outside-link.txt");
        writeFileSync(outsideFile, "");
        symlinkSync(outsideFile, outsideLink);
        expect.soft(check(outsideLink)).toMatchObject({ decision: "deny", reasonCode: "outside-envelope" });

        const sibling = `${dirname(inWorkspace)}\\sibling.txt`;
        const siblingLink = join(dirname(inWorkspace), "sibling-link.txt");
        writeFileSync(sibling, "");
        symlinkSync(sibling, siblingLink);
        expect(realpathSync.native(siblingLink)).toBe(sibling);
        expect.soft(check(siblingLink)).toMatchObject({ decision: "deny", reasonCode: "outside-envelope" });
      } else {
        expect.soft(check(inWorkspace, "read_file", join(outside, "linked.txt"))).toMatchObject({ decision: "deny", reasonCode: "outside-envelope" });
      }
      expect.soft(check(inWorkspace, "grep_files")).toMatchObject({ decision: "deny", reasonCode: "outside-envelope" });
      expect.soft(manager.checkDetailed("web_fetch", "builtin", "network", undefined, {
        sessionId, reportUnattendedDenials: false, unattendedNetwork: { host: "fixture.invalid", port: 443, sandboxed: true, connection: true },
      }).decision).toBe("deny");
      child.finish({ summary: "done" });
      expect(await run).toMatchObject({ status: "completed", output: "done" });
      expect(plan).not.toHaveBeenCalled();
    });
  } finally {
    plan.mockRestore();
  }
});

it("with the production parts and a workspace provider, an authorised template run starts, is stored in the run file and completes", async () => {
  // Only the workspace provider is the harness's, and with it no session is bound: its folders are not under the home (the real ones are, below).
  const h = await stageRunHarness({ wiring: (store, harness) => ({ ...workflowEngineExtensions(store, harness.templates, runScopePermissions(), unavailableOutputAdapter), workspace: harness.workspace, workspaceBinding: undefined }) });
  try {
    const version = await h.confirm([auto("a"), auto("b", ["a"])]);
    const id = await h.addItem(version);
    const run = h.start(id, h.local(version));
    (await h.untilLive(1))[0].finish({ summary: "first" });
    (await h.untilSpawned(2))[1].finish({ summary: "second" });
    expect(await run).toMatchObject({ status: "completed", output: "second" });

    const row = await h.board.get(id);
    if (row.status !== "found") throw new Error("item not found");
    const runId = row.item.runId ?? "";
    // The run file holds the run; the board file names it by id and holds none of its fields.
    const runFile = readFileSync(join(h.dir, "workflow-runs.json"), "utf8");
    expect(runFile).toContain(runId);
    expect(runFile).toContain(version.graphHash);
    const boardFile = readFileSync(h.boardPath, "utf8");
    expect(boardFile).toContain(runId);
    for (const field of ["stageRuns", "runStartedBy", "graphHash", "runWorkspace", "settled"]) expect(boardFile).not.toContain(field);
    expect(await h.runOf(runId)).toMatchObject({
      itemId: id, pin: h.pinOf(version), runStartedBy: { kind: "local-create-and-run" }, settled: { status: "completed" },
      stageRuns: [{ stageId: "a", status: "passed", output: "first" }, { stageId: "b", status: "passed", output: "second" }],
    });
  } finally {
    await h.cleanup();
  }
});

it("with the production parts alone a run works in stage folders under the home and leaves its output folder", async () => {
  const h = await stageRunHarness({ wiring: (store, { templates, waking }) => {
    const parts = workflowEngineExtensions(store, templates, runScopePermissions(), unavailableOutputAdapter);
    const { workspace } = parts;
    const release = workspace.release.bind(workspace);
    vi.spyOn(workspace, "release").mockImplementation(waking(release));
    return parts;
  } });
  try {
    const version = await h.confirm([auto("a"), auto("b", ["a"])]);
    const id = await h.addItem(version);
    const run = h.start(id, h.local(version));
    const [first] = await h.untilLive(1);
    const stageRoot = first.input.projectRoot ?? "";
    expect(realpathSync.native(stageRoot).startsWith(join(realpathSync.native(aveHome()), "worktrees"))).toBe(true);
    writeFileSync(join(stageRoot, "result.md"), "made by the first stage\n");
    first.finish({ summary: "first" });
    (await h.untilSpawned(2))[1].finish({ summary: "second" });
    expect(await run).toMatchObject({ status: "completed", output: "second" });
    const row = await h.board.get(id);
    if (row.status !== "found") throw new Error("item not found");
    expect((await h.runOf(row.item.runId ?? ""))?.runWorkspace).toMatchObject({ kind: "folder", runRoot: dirname(stageRoot) });
    await h.untilWorkspaceCalls(() => { expect(existsSync(stageRoot)).toBe(false); }, "the stage folder to be released", 5_000);
  } finally {
    await h.cleanup();
  }
});

it("the production parts give a discard the project of each run whose record went: a card's root at once, a schedule's approved one once read", async () => {
  const given: Map<string, string>[] = [];
  const items: Map<string, number>[] = [];
  const atOnce: { removed: readonly RemovedRun[]; projects: () => Map<string, string> | undefined }[] = [];
  const h = await stageRunHarness({ wiring: (store, harness) => {
    const parts = workflowEngineExtensions(store, harness.templates, runScopePermissions(), unavailableOutputAdapter);
    vi.spyOn(parts.workspace, "discard").mockImplementation(harness.waking(async (projects) => {
      given.push(rootsOf(projects));
      items.push(new Map([...projects].map(([runId, named]) => [runId, named.itemId])));
      return [];
    }));
    // A row's removal asks for a discard as soon as its record's has been announced: the first to begin from the announcement on
    // is the one that answers it.
    const announce = store.runs.onRunsRemoved;
    store.runs.onRunsRemoved = (removed) => {
      const asked = given.length;
      announce?.(removed);
      store.onItemRemoved?.();
      atOnce.push({ removed, projects: () => given[asked] });
    };
    return { ...parts, workspace: harness.workspace, workspaceBinding: undefined };
  } });
  try {
    const A = "/projects/a";
    const B = "/projects/b";
    const version = await h.confirm([stageOf("a")]);
    const onB = await h.confirm([stageOf("a", { envelope: emptyStageEnvelope() })], { scope: { kind: "project", projectRoot: B } });
    const attachment = await h.attach(onB, { kind: "project", projectRoot: B });
    const card = await h.addItem(version, A);
    const scheduled = await h.addItem(onB, B);
    const plain = await h.addItem(version);
    void h.start(card, h.local(version, A));
    void h.start(scheduled, attachment.source);
    void h.start(plain, h.local(version));
    await h.untilLive(3);
    const [cardRun, scheduledRun, plainRun] = await Promise.all([card, scheduled, plain].map(async id => (await h.item(id)).runId ?? ""));
    for (const id of [card, scheduled, plain]) expect(await h.board.remove(id)).toMatchObject({ status: "deleted" });
    await h.untilWorkspaceCalls(() => {
      expect(atOnce.flatMap(entry => entry.removed.map(run => run.runId)).sort()).toEqual([cardRun, scheduledRun, plainRun].sort());
    }, "all three removed runs to be announced", 5_000);
    expect(atOnce.find(entry => entry.removed.some(run => run.runId === cardRun))?.projects()?.get(cardRun)).toBe(A);
    // A run with no project has none to give, and is left to the provider as one.
    await h.untilWorkspaceCalls(() => { expect(given.at(-1)).toEqual(new Map([[cardRun, A], [scheduledRun, B]])); }, "both project roots to be passed to discard", 5_000);
    // Each with the item it was a run of: the two name the run's folder.
    expect(items.at(-1)).toEqual(new Map([[cardRun, card], [scheduledRun, scheduled]]));
  } finally {
    await h.cleanup();
  }
});

it("keeps a removed run waiting while its schedule cannot be read, and reads it again with the next removal", async () => {
  const given: Map<string, string>[] = [];
  const waiting: boolean[] = [];
  let run = "";
  const h = await stageRunHarness({ wiring: (store, harness) => {
    const parts = workflowEngineExtensions(store, harness.templates, runScopePermissions(), unavailableOutputAdapter);
    vi.spyOn(parts.workspace, "discard").mockImplementation(harness.waking(async (projects, waits) => {
      given.push(rootsOf(projects));
      waiting.push(waits?.(run) ?? false);
      return [];
    }));
    return { ...parts, workspace: harness.workspace, workspaceBinding: undefined };
  } });
  try {
    const B = "/projects/b";
    const onB = await h.confirm([stageOf("a", { envelope: emptyStageEnvelope() })], { scope: { kind: "project", projectRoot: B } });
    const attachment = await h.attach(onB, { kind: "project", projectRoot: B });
    const scheduled = await h.addItem(onB, B);
    void h.start(scheduled, attachment.source);
    await h.untilLive(1);
    run = (await h.item(scheduled)).runId ?? "";
    vi.spyOn(h.templates, "getAttachment").mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
    expect(await h.board.remove(scheduled)).toMatchObject({ status: "deleted" });
    await h.untilWorkspaceCalls(() => { expect(waiting.at(-1)).toBe(true); }, "a discard that leaves the run waiting", 5_000);
    expect(given.at(-1)?.has(run)).toBe(false);
    h.board.onItemRemoved?.();
    await h.untilWorkspaceCalls(() => { expect(given.at(-1)?.get(run)).toBe(B); }, "the project read again", 5_000);
    expect(waiting.at(-1)).toBe(false);
  } finally {
    await h.cleanup();
  }
});

/** The production parts with a provider whose discards are noted and take in hand the runs `taken` names; `announce` is a removal
 * the run store tells of, and resolves to what the discard it asked for was given, once that discard's answer is taken in. */
async function withNotedDiscards(run: (announce: (runs: [runId: string, projectRoot: string][]) => Promise<Map<string, string> | undefined>, taken: string[]) => Promise<void>): Promise<void> {
  const given: Map<string, string>[] = [];
  const taken: string[] = [];
  const h = await stageRunHarness({ wiring: (store, harness) => {
    const parts = workflowEngineExtensions(store, harness.templates, runScopePermissions(), unavailableOutputAdapter);
    vi.spyOn(parts.workspace, "discard").mockImplementation(harness.waking(async (projects) => { given.push(rootsOf(projects)); return [...taken]; }));
    return { ...parts, workspace: harness.workspace, workspaceBinding: undefined };
  } });
  try {
    const pin = h.pinOf(await h.confirm([stageOf("a")]));
    await run(async (runs) => {
      const asked = given.length;
      h.board.runs.onRunsRemoved?.(runs.map(([runId, projectRoot]): RemovedRun => ({ runId, itemId: 1, runStartedBy: { kind: "local-create-and-run", pin, projectRoot } })));
      await h.untilWorkspaceCalls(() => { expect(given.length).toBeGreaterThan(asked); }, "a discard after a removal announcement", 5_000);
      await new Promise(resolve => setImmediate(resolve));
      return given.at(-1);
    }, taken);
  } finally {
    await h.cleanup();
  }
}

it("the production parts keep a removed record's project only until a discard has taken its run in hand", () => withNotedDiscards(async (announce, taken) => {
  // The provider took the first two in hand, one taken apart and one left whole: it tells them alike. The third's row is still listed.
  taken.push("cleaned", "left-whole");
  expect(await announce([["cleaned", "/projects/a"], ["left-whole", "/projects/b"], ["waiting", "/projects/c"]]))
    .toEqual(new Map([["cleaned", "/projects/a"], ["left-whole", "/projects/b"], ["waiting", "/projects/c"]]));
  taken.length = 0;
  expect(await announce([["next", "/projects/d"]])).toEqual(new Map([["waiting", "/projects/c"], ["next", "/projects/d"]]));
}));

it("the production parts keep the projects of the newest 256 removed records that wait, and no older one", () => withNotedDiscards(async (announce) => {
  await announce([["stale", "/projects/a"], ["kept", "/projects/b"]]);
  const later = await announce(Array.from({ length: 255 }, (_, index): [string, string] => [`later-${index}`, "/projects/c"]));
  expect(later?.size).toBe(256);
  expect([later?.has("stale"), later?.get("kept"), later?.has("later-254")]).toEqual([false, "/projects/b", true]);
}));

interface GitRunScene {
  h: Awaited<ReturnType<typeof stageRunHarness>>;
  repo: string;
  run: { itemId: number; runId: string };
  runRoot: string;
  /** The production provider's discards, as they were asked for. */
  discard: MockInstance<StageWorkspaceProvider["discard"]>;
  /** The removal of the run's record, as the run store tells of one a schedule or a card started. */
  removed: (by: "schedule" | "card") => RemovedRun;
  /** Lets the schedule's approved project be read. */
  answer: () => void;
  /** Holds the next read of the stores that a discard has not begun yet, until what it returns is called. */
  hold: () => () => void;
  /** The warnings that a run was left whole for want of its project. */
  unverified: () => string[];
}

/** The production parts and their own provider on a repository of the test's, with a git run of a row that is not on the board and
 * has no record left: only the root its removed record named lets it be taken apart. The run and the repository go with the test. */
async function withGitRun(work: (scene: GitRunScene) => Promise<void>): Promise<void> {
  const fx = gitFixture();
  const said = vi.spyOn(console, "warn");
  let answer = (): void => undefined;
  const reading = new Promise<void>((resolve) => { answer = resolve; });
  const gates: Promise<void>[] = [];
  let parts: ReturnType<typeof workflowEngineExtensions> | undefined;
  let discard: GitRunScene["discard"] | undefined;
  let h: Awaited<ReturnType<typeof stageRunHarness>> | undefined;
  let opened: (() => Promise<void>) | undefined;
  try {
    vi.stubEnv("GIT_CONFIG_GLOBAL", fx.env.GIT_CONFIG_GLOBAL ?? "");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    h = await stageRunHarness({ wiring: (store, harness) => {
      const read = store.runsWithoutItem.bind(store);
      vi.spyOn(store, "runsWithoutItem").mockImplementation(async () => { await gates.shift(); return read(); });
      parts = workflowEngineExtensions(store, {
        getAttachment: async (id) => { await reading; return { ...await harness.templates.getAttachment(id), approvedScope: { kind: "project", projectRoot: fx.repo } } as never; },
        resolveVersion: pin => harness.templates.resolveVersion(pin),
      }, runScopePermissions(), unavailableOutputAdapter);
      const { workspace } = parts;
      const discardWorkspace = workspace.discard.bind(workspace);
      discard = vi.spyOn(workspace, "discard").mockImplementation(harness.waking(discardWorkspace));
      return { ...parts, workspace: harness.workspace, workspaceBinding: undefined };
    } });
    const version = await h.confirm([stageOf("a")]);
    const pin = h.pinOf(version);
    await h.addItem(version);
    const workspace = parts?.workspace;
    if (workspace === undefined || discard === undefined) throw new Error("the parts were not chosen");
    const run = { itemId: 99, runId: `run-wiring-${process.pid}-${Date.now()}`, runKey: "key", projectRoot: fx.repo };
    const open = await workspace.open(run, fx.repo);
    if (!open.ok) throw new Error(open.code);
    // What a failed assertion leaves of the run goes before the repository does.
    opened = () => workspace.release(run, "all");
    await work({
      h, repo: fx.repo, run, runRoot: open.workspace.runRoot, answer, discard,
      removed: by => ({ runId: run.runId, itemId: run.itemId, runStartedBy: by === "card"
        ? { kind: "local-create-and-run", pin, projectRoot: fx.repo }
        : { kind: "schedule-attachment", attachmentId: "attachment", pin, firedAt: "2026-11-16T00:00:00.000Z" } }),
      hold: () => {
        let open = (): void => undefined;
        gates.push(new Promise<void>((resolve) => { open = resolve; }));
        return () => open();
      },
      unverified: () => said.mock.calls.map(line => line.join(" ")).filter(line => line.includes("cleanup is unverified")),
    });
  } finally {
    said.mockRestore();
    try {
      await opened?.().catch(() => undefined);
      vi.unstubAllEnvs();
      await h?.cleanup();
    } finally {
      await fx.done();
    }
  }
}

it("a discard a row's removal asks for while a schedule's approved project is still being read waits for it: the git run goes, with no warning", () => withGitRun(async ({ h, repo, run, runRoot, discard, removed, answer, unverified }) => {
  h.board.runs.onRunsRemoved?.([removed("schedule")]);
  h.board.onItemRemoved?.();
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(discard).not.toHaveBeenCalled();
  answer();
  await h.untilWorkspaceCalls(() => { expect(existsSync(runRoot)).toBe(false); }, "the git run folder to be discarded", 20_000);
  // The two that waited are answered by one discard, which has the root; one more follows it and finds the run gone.
  expect.soft(discard.mock.calls[0]?.[0].get(run.runId)?.projectRoot).toBe(repo);
  expect.soft(unverified()).toEqual([]);
}));

it.each([
  ["is still being read", "schedule"],
  ["was noted after that discard was given its roots", "card"],
] as const)("a discard already at its read of the stores leaves a git run whose project %s to the next one: the run goes, with no warning", (_when, by) => withGitRun(async ({ h, runRoot, discard, removed, answer, hold, unverified }) => {
  const first = hold();
  h.board.onItemRemoved?.();
  expect(discard).toHaveBeenCalledTimes(1);
  // The run's record goes while the first discard waits for the stores. A card's root is noted at once, and the discard that
  // removal asks for follows the first; a schedule's is asked for only once its project was read.
  h.board.runs.onRunsRemoved?.([removed(by)]);
  first();
  await discard.mock.results[0]?.value;
  expect.soft(existsSync(runRoot)).toBe(true);
  expect.soft(unverified()).toEqual([]);
  answer();
  await h.untilWorkspaceCalls(() => { expect(existsSync(runRoot)).toBe(false); }, "the git run folder to be discarded", 20_000);
  expect.soft(unverified()).toEqual([]);
}));

it("a discard that began before a run's root was noted leaves the run to the one given the root, also when that one leaves the run's folder: one warning, and the run taken in hand once", () => withGitRun(async ({ h, repo, run, runRoot, discard, removed, hold, unverified }) => {
  // The record names a repository the open project is not in: a discard given the root leaves the run whole, with a warning.
  const record = join(runRoot, RUN_FILE);
  const written = readFileSync(record, "utf8");
  setPath(record, ["repo", "gitDir"], join(dirname(repo), "elsewhere", ".git"));
  try {
    const first = hold();
    h.board.onItemRemoved?.();
    expect(discard).toHaveBeenCalledTimes(1);
    h.board.runs.onRunsRemoved?.([removed("card")]);
    // Whatever that removal started at once has ended, and its answer was taken in, before the first discard goes on.
    await Promise.all(discard.mock.results.slice(1).map(result => result.value as Promise<unknown>));
    await new Promise(resolve => setImmediate(resolve));
    first();
    await h.untilWorkspaceCalls(() => { expect(discard).toHaveBeenCalledTimes(2); }, "the second discard call", 20_000);
    const taken = await Promise.all(discard.mock.results.map(result => result.value as Promise<readonly string[]>));
    expect.soft(taken.flat()).toEqual([run.runId]);
    expect.soft(unverified()).toEqual([expect.stringContaining("repo.gitDir")]);
    expect.soft(existsSync(runRoot)).toBe(true);
  } finally {
    writeFileSync(record, written);
  }
}));

it("one deletion that the run store and the board both tell of, of a run whose root is known and whose folder stays: one warning, and the run taken in hand once", () => withGitRun(async ({ h, repo, run, runRoot, discard, removed, unverified }) => {
  const record = join(runRoot, RUN_FILE);
  const written = readFileSync(record, "utf8");
  setPath(record, ["repo", "gitDir"], join(dirname(repo), "elsewhere", ".git"));
  const taken = async (): Promise<string[]> => (await Promise.all(discard.mock.results.map(result => result.value as Promise<readonly string[]>))).flat();
  try {
    // The removed record's discard is given the root and runs; the row's removal asks while it does, and is answered by one more.
    h.board.runs.onRunsRemoved?.([removed("card")]);
    h.board.onItemRemoved?.();
    await h.untilWorkspaceCalls(() => { expect(discard).toHaveBeenCalledTimes(2); }, "the second discard call", 20_000);
    expect.soft(await taken()).toEqual([run.runId]);
    expect.soft(unverified()).toEqual([expect.stringContaining("repo.gitDir")]);
    expect.soft(existsSync(runRoot)).toBe(true);
  } finally {
    writeFileSync(record, written);
  }
}));

interface HeldDiscard { given: Map<string, string>; answer: (taken: readonly string[]) => void; fail: (error: Error) => void }

/** The production parts with a provider whose discards stay open until the test answers them; `announce` is a removal the run store
 * tells of, awaited until the discard it asks for was given its projects, and `settled` waits until an answer has been taken in. */
async function withHeldDiscards(run: (announce: (runs: [runId: string, projectRoot: string][]) => Promise<void>, discards: HeldDiscard[], settled: () => Promise<void>) => Promise<void>): Promise<void> {
  const discards: HeldDiscard[] = [];
  const h = await stageRunHarness({ wiring: (store, harness) => {
    const parts = workflowEngineExtensions(store, harness.templates, runScopePermissions(), unavailableOutputAdapter);
    vi.spyOn(parts.workspace, "discard").mockImplementation(projects => new Promise((answer, fail) => { discards.push({ given: rootsOf(projects), answer, fail }); }));
    return { ...parts, workspace: harness.workspace, workspaceBinding: undefined };
  } });
  try {
    const pin = h.pinOf(await h.confirm([stageOf("a")]));
    const settled = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    await run(async (runs) => {
      h.board.runs.onRunsRemoved?.(runs.map(([runId, projectRoot]): RemovedRun => ({ runId, itemId: 1, runStartedBy: { kind: "local-create-and-run", pin, projectRoot } })));
      await settled();
    }, discards, settled);
  } finally {
    await h.cleanup();
  }
}

it("a project noted while a discard is still running is kept for the next one, whatever that discard then says it took", () => withHeldDiscards(async (announce, discards, settled) => {
  await announce([["early", "/projects/a"]]);
  // While the first discard runs: a run it never saw, and the first run noted again under another root.
  await announce([["late", "/projects/b"], ["early", "/projects/c"]]);
  // One discard at a time: the one that removal asked for begins when the first has ended.
  expect(discards.map(discard => discard.given)).toEqual([new Map([["early", "/projects/a"]])]);
  discards[0]?.answer(["early", "late"]);
  await settled();
  expect(discards.map(discard => discard.given)).toEqual([new Map([["early", "/projects/a"]]), new Map([["early", "/projects/c"], ["late", "/projects/b"]])]);
  discards[1]?.answer([]);
  await settled();
  await announce([["next", "/projects/d"]]);
  expect(discards[2]?.given).toEqual(new Map([["early", "/projects/c"], ["late", "/projects/b"], ["next", "/projects/d"]]));
}));

it("a discard that fails keeps every project it was given", () => withHeldDiscards(async (announce, discards, settled) => {
  await announce([["first", "/projects/a"], ["second", "/projects/b"]]);
  discards[0]?.fail(new Error("fixture: the discard failed"));
  await settled();
  await announce([["next", "/projects/c"]]);
  expect(discards[1]?.given).toEqual(new Map([["first", "/projects/a"], ["second", "/projects/b"], ["next", "/projects/c"]]));
}));

function isolationPlan(rawIp: "blocked" | "unknown") {
  return {
    ...buildHostShellExecutionPlan({
      platform: process.platform,
      requestedSandbox: true,
      activeCapability: { kind: "os-sandbox", confidence: "verified", platform: process.platform, reason: "Test boundary",
        confines: { filesystem: true, process: true, network: true } },
    }),
    substrate: "mxc" as const,
    egressProtocolCoverage: { dns: "brokered" as const, rawIp },
  };
}

async function isolationHarness(onSpawn?: () => void, effects: ToolEffectResolver | null = { effectOf: () => "safe" }, script?: () => { summary: string }) {
  const manager = runScopePermissions();
  manager.setUnattendedToolEffectResolver(createToolEffectResolver(boardParentToolRegistry()));
  const h = await stageRunHarness({
    onSpawn, script,
    wiring: (store, harness) => ({
      ...workflowEngineExtensions(store, harness.templates, manager, unavailableOutputAdapter, effects),
      workspace: harness.workspace, workspaceBinding: undefined,
    }),
  });
  return { h, manager };
}

async function pinIsolationSchedule(h: Awaited<ReturnType<typeof stageRunHarness>>, stage: TemplateStage) {
  const version = await h.confirm([stage]);
  const { source } = await h.attach(version);
  return { version, source, itemId: await h.addItem(version) };
}

it.each([
  ["boundary-unverified", { egressProtocolCoverage: { dns: "brokered", rawIp: "unknown" } }, false],
  ["sandbox-unavailable", { sandboxed: false }, false],
  ["platform-not-qualified", { substrate: "os-sandbox" }, false],
  ["read-narrowing-unavailable", {}, true],
] as const)("persists and projects %s when admission refuses before spawn", async (reason, patch, narrow) => {
  const plan = vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockReturnValue({ ...isolationPlan("blocked"), ...patch });
  const { h } = await isolationHarness();
  try {
    await h.runThenEnd(async () => {
      const envelope = narrow ? { ...readEnvelope, readRoots: [join(h.dir, "protected")] } : readEnvelope;
      const floor = vi.spyOn(shellPolicy, "protectedReadDenyMatcher");
      if (narrow) floor.mockReturnValue(path => path === envelope.readRoots[0] ? path : undefined);
      try {
        const { itemId, source, version } = await pinIsolationSchedule(h, { ...auto("a"), toolScope: "all", envelope });
        await h.start(itemId, source);
        expect(h.children).toHaveLength(0);
        const { record } = await h.item(itemId);
        if (!record) throw new Error("Missing stored run");
        const blocked = { code: "isolation-unproven", reason };
        expect(record.stageRuns[0]).toMatchObject({ status: "failed", blocked });
        expect(projectWorkflowRun(record, version).stages[0]?.blocked).toMatchObject(blocked);
      } finally {
        floor.mockRestore();
      }
    });
  } finally {
    plan.mockRestore();
  }
});

it("refuses the link before a stage can complete on prose when isolation proof is lost", async () => {
  const plan = vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockReturnValue(isolationPlan("blocked"));
  const model = vi.fn(() => ({ summary: "Stage complete" }));
  const { h } = await isolationHarness(() => plan.mockReturnValue(isolationPlan("unknown")), undefined, model);
  try {
    await h.runThenEnd(async () => {
      const { itemId, source, version } = await pinIsolationSchedule(h, { ...auto("a"), toolScope: "all", envelope: readEnvelope });
      await h.start(itemId, source);
      const { record } = await h.item(itemId);
      if (!record) throw new Error("Missing stored run");
      const blocked = { code: "isolation-unproven", reason: "boundary-unverified" };
      expect(record.stageRuns[0]).toMatchObject({ status: "failed", blocked });
      expect(projectWorkflowRun(record, version).stages[0]?.blocked).toMatchObject(blocked);
      expect(model).not.toHaveBeenCalled();
      expect(h.events.some(event => event.phase === "executing" && event.runSessionId !== undefined)).toBe(false);
      expect(unattendedStageOf("child-1")).toBeUndefined();
    });
  } finally {
    plan.mockRestore();
  }
});

it("registers a linked stage and permanently denies reads after live proof loss", async () => {
  const plan = vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockReturnValue(isolationPlan("blocked"));
  const { h, manager } = await isolationHarness(() => {
    expect(unattendedStageOf("child-1")).toBeUndefined();
  });
  const notify = () => sandboxCapability.setActiveSandboxCapability(sandboxCapability.detectSandboxCapability());
  try {
    await h.runThenEnd(async () => {
      const { itemId, source } = await pinIsolationSchedule(h, { ...auto("a"), toolScope: "all", envelope: readEnvelope });
      const run = h.start(itemId, source);
      const [child] = await h.untilLive(1);
      const entry = unattendedStageOf(child.sessionId);
      expect(entry?.isolation.proven).toBe(true);
      const grandchild = "isolation-grandchild";
      expect(inheritUnattendedStage(grandchild, child.sessionId)).toBe(true);
      try {
        const check = (sessionId: string) => manager.checkDetailed("read_file", "builtin", "read", undefined, { sessionId });
        expect(check(child.sessionId).decision).toBe("allow");
        plan.mockReturnValue(isolationPlan("unknown"));
        notify();
        expect(check(child.sessionId)).toMatchObject({ decision: "deny", reasonCode: "isolation-unproven" });
        expect(check(grandchild)).toMatchObject({ decision: "deny", reasonCode: "isolation-unproven" });
        plan.mockReturnValue(isolationPlan("blocked"));
        notify();
        expect(check(grandchild)).toMatchObject({ decision: "deny", reasonCode: "isolation-unproven" });
        child.finish();
        await run;
        expect(unattendedStageOf(child.sessionId)).toBeUndefined();
      } finally {
        endUnattendedStage(grandchild);
      }
    });
  } finally {
    plan.mockRestore();
  }
});

it("records the exact admitted PATH folder in audit and run evidence", async () => {
  const plan = vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockReturnValue(isolationPlan("blocked"));
  const { h } = await isolationHarness();
  const capture = collectPermissionEvents();
  const home = join(realpathSync.native(h.dir), "profile");
  const bin = join(home, "toolchain", "bin");
  mkdirSync(bin, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", [home, bin].join(delimiter));
  try {
    await h.runThenEnd(async () => {
      const { itemId, source, version } = await pinIsolationSchedule(h, { ...auto("a"), toolScope: "all", envelope: readEnvelope });
      const run = h.start(itemId, source);
      const [child] = await h.untilLive(1);
      const { record } = await h.item(itemId);
      if (!record) throw new Error("Missing stored run");
      expect(projectWorkflowRun(record, version).stages[0]?.toolchainReadRoots).toEqual([expect.stringContaining("toolchain")]);
      expect(capture.events).toContainEqual(expect.objectContaining({
        event: "unattended_stage_toolchain_reads", roots: JSON.stringify(record.stageRuns[0]?.toolchainReadRoots),
      }));
      child.finish();
      await run;
    });
  } finally {
    capture.restore();
    plan.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("refuses an all-tools scheduled version when boot has no effect resolver", async () => {
  const { h } = await isolationHarness(undefined, null);
  await h.runThenEnd(async () => {
    const { itemId, source } = await pinIsolationSchedule(h, {
      ...auto("a"), toolScope: "all", envelope: emptyStageEnvelope(),
    });
    expect(await h.start(itemId, source)).toMatchObject({ status: "error", reasonCode: "unattended-not-read-only" });
    expect(h.children).toHaveLength(0);
  });
});
