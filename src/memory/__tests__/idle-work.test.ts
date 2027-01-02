import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requiredFixture } from "../../__tests__/support/required-fixture.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { CutOffAnswerError } from "../../shared/cut-off-answer.js";
import { registerAveHomeTrustFixture } from "../../shared/__tests__/ave-home-trust-fixture.js";
import { openMemoryStore } from "./support/memory-store.js";
import { trustedMemoryStore } from "./support/trusted-memory-store.js";
import { IdleSchedulerService } from "../../main/idle-scheduler.js";
import { readIdleWork, undoIdleWork } from "../idle-work-log.js";
import { MemoryConsolidationService, MemoryMaintenanceCoordinator } from "../memory-consolidation-service.js";
import { MemoryLifecycleService } from "../memory-lifecycle-service.js";
import type { MemoryManager } from "../memory-manager.js";
import type { MemoryReviewerCallOptions } from "../memory-reviewer-service.js";
import { PreferenceRefreshService } from "../preference-refresh-service.js";

const PROFILE = "# User Preferences\n## Summary\n- Short Korean answers.\n## Communication Style\n- Direct.\n## Workflow Preferences\n## Standing Constraints\n";

const trust = registerAveHomeTrustFixture();
let dir: string;
let store: MemoryManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-idle-work-"));
  store = openMemoryStore(dir);
});
afterEach(async () => { await cleanupTmpDir(dir); });

const save = (title: string, content: string) => store.saveMemory(title, content, { kind: "preference", source: "user" }, "user");

type Answer = (task: string, prompt: string, options: MemoryReviewerCallOptions) => string | Promise<string>;
const goodAnswer: Answer = (task) => task === "preference" ? PROFILE : task === "consolidation" ? "- Overview" : '{"v":1,"retire":[],"expire":[]}';

function wire(manager: MemoryManager, answer: Answer = goodAnswer, extra: { isWorkRunning?: () => boolean; idleRecheckMs?: number } = {}) {
  const review = vi.fn(async (task: string, prompt: string, options: MemoryReviewerCallOptions = {}) => answer(task, prompt, options));
  const memoryReviewer = { review };
  const scheduler = new IdleSchedulerService({ logger: () => {} });
  const coordinator = new MemoryMaintenanceCoordinator({
    idleScheduler: scheduler,
    preferenceRefreshService: new PreferenceRefreshService({ memoryManager: manager, memoryReviewer, isIdleRefreshEnabled: () => true }),
    memoryConsolidationService: new MemoryConsolidationService({ memoryManager: manager, memoryReviewer, isIdleConsolidationEnabled: () => true }),
    memoryLifecycleService: new MemoryLifecycleService({ memoryManager: manager, memoryReviewer }),
    ...extra,
  });
  coordinator.start();
  return { review, scheduler, coordinator, tasks: () => review.mock.calls.map(([task]) => task).sort() };
}

it("runs each idle step once, lists the changes, and sends nothing again while no memory changed, also after a restart", async () => {
  await save("Language", "Answer in Korean.");
  await save("Tone", "Keep it short.");
  const first = wire(store);
  await first.coordinator.runOnIdle();
  expect(first.tasks()).toEqual(["consolidation", "preference", "retirement"]);
  expect(store.getUserPreferences()).toBe(PROFILE);
  expect(readIdleWork(store, {}).map((item) => item.kind)).toEqual(["overview", "preferences"]);
  await first.coordinator.runOnIdle();
  expect(first.review).toHaveBeenCalledTimes(3);

  const restarted = wire(openMemoryStore(dir));
  await restarted.coordinator.runOnIdle();
  expect(restarted.review).not.toHaveBeenCalled();
});

it("asks for nothing when there is no saved memory", async () => {
  const { coordinator, review } = wire(store);
  await coordinator.runOnIdle();
  expect(review).not.toHaveBeenCalled();
});

it.each([
  ["an empty answer", ""],
  ["a refusal", "I cannot help with that."],
  ["headings and empty bullets only", "# User Preferences\n## Summary\n- \n## Communication Style\n-\n## Workflow Preferences\n"],
])("keeps the profile when the model returns %s", async (_name, answer) => {
  await store.updateUserPreferences("# User Preferences\n- Mine\n");
  await save("Language", "Answer in Korean.");
  await wire(store, (task) => task === "preference" ? answer : "").coordinator.runOnIdle();
  // The same sources are not paid for a second time.
  const again = wire(openMemoryStore(dir));
  await again.coordinator.runOnIdle();
  expect(again.tasks()).not.toContain("preference");
  expect(store.getUserPreferences()).toBe("# User Preferences\n- Mine\n");
  expect(readIdleWork(store, {}).filter((entry) => entry.kind === "preferences")).toEqual([]);
});

it.each([
  ["was cut off", () => { throw new CutOffAnswerError(PROFILE); }],
  ["came back too long to be refreshed again", () => PROFILE + "- Prefers short answers.\n".repeat(400)],
])("leaves a profile alone once its rewrite %s, until the person changes it", async (_case, badAnswer) => {
  await store.updateUserPreferences("# User Preferences\n- 금요일에는 배포하지 않기\n");
  await save("Language", "Answer in Korean.");
  const cut: Answer = (task, _prompt, options) => {
    if (task !== "preference") return goodAnswer(task, "", options);
    expect(options.rejectCutOff).toBe(true);
    return badAnswer();
  };
  await wire(store, cut).coordinator.runOnIdle();
  expect(store.getUserPreferences()).toBe("# User Preferences\n- 금요일에는 배포하지 않기\n");
  await save("Tone", "Be brief.");
  const next = wire(openMemoryStore(dir));
  await next.coordinator.runOnIdle();
  expect(next.tasks()).not.toContain("preference");
  await store.updateUserPreferences("# User Preferences\n- 짧게\n");
  const edited = wire(openMemoryStore(dir));
  await edited.coordinator.runOnIdle();
  expect(edited.tasks()).toContain("preference");
});

it("does not ask for a Korean profile that would not fit in the answer", async () => {
  await store.updateUserPreferences(`# User Preferences\n## Summary\n${"- 보고서는 결론을 먼저 쓴다\n".repeat(280)}`);
  await save("Language", "Answer in Korean.");
  const { coordinator, tasks } = wire(store);
  await coordinator.runOnIdle();
  expect(tasks()).not.toContain("preference");
});

it.each([
  ["cut off", () => { throw new CutOffAnswerError("- Answer in Korean.\n- Deploy on Friday only if"); }],
  ["empty", () => "  "],
])("writes no overview from an answer that is %s, and tries the same notes again after the pause", async (_case, badAnswer) => {
  await save("Language", "Answer in Korean.");
  let bad = true;
  const { coordinator, tasks } = wire(store, (task, prompt, options) =>
    task === "consolidation" && bad ? badAnswer() : goodAnswer(task, prompt, options));
  const overviews = () => readdirSync(join(dir, "memories")).filter((name) => name.endsWith(".md"))
    .filter((name) => readFileSync(join(dir, "memories", name), "utf8").includes("# Long-term Memory Overview"));
  const calls = () => tasks().filter((task) => task === "consolidation").length;
  const clock = vi.spyOn(Date, "now");
  try {
    const start = Date.now();
    await coordinator.runOnIdle();
    await coordinator.runOnIdle();
    expect(calls()).toBe(1);
    expect(overviews()).toEqual([]);
    bad = false;
    clock.mockReturnValue(start + 61 * 60_000);
    await coordinator.runOnIdle();
    expect(calls()).toBe(2);
    expect(overviews()).toHaveLength(1);
  } finally {
    clock.mockRestore();
  }
});

it("sends nothing for a profile edited outside Ave, which waits for the person's review", async () => {
  const { dir: home, manager } = trustedMemoryStore(trust);
  await manager.saveMemory("Language", "Answer in Korean.", { kind: "preference", source: "user" }, "user");
  const edited = "# User Preferences\n- Written in an editor\n";
  writeFileSync(join(home, "user-preferences.md"), edited);
  const { coordinator, tasks } = wire(manager);
  await coordinator.runOnIdle();
  expect(tasks()).not.toContain("preference");
  expect(readFileSync(join(home, "user-preferences.md"), "utf8")).toBe(edited);
  expect(readIdleWork(manager, {}).map(({ kind }) => kind)).toEqual(["overview"]);
});

it("does not rewrite a profile that is longer than what one request carries", async () => {
  const long = `# User Preferences\n${"- a line of mine\n".repeat(500)}`;
  await store.updateUserPreferences(long);
  await save("Language", "Answer in Korean.");
  const { coordinator, tasks } = wire(store);
  await coordinator.runOnIdle();
  expect(tasks()).not.toContain("preference");
  expect(store.getUserPreferences()).toBe(long);
});

it("takes each change back once, and does not make it again until a memory changes", async () => {
  const before = store.getUserPreferences();
  await save("Language", "Answer in Korean.");
  const { coordinator } = wire(store);
  await coordinator.runOnIdle();
  const [overview, preferences] = readIdleWork(store, {});
  expect(store.getPromptLongTermMemoryOverview()).toContain("Overview");
  await expect(undoIdleWork(store, requiredFixture(preferences).id)).resolves.toEqual({ ok: true, undone: "idle-work" });
  await expect(undoIdleWork(store, requiredFixture(overview).id)).resolves.toEqual({ ok: true, undone: "idle-work" });
  expect(store.getUserPreferences()).toBe(before);
  expect(store.getPromptLongTermMemoryOverview()).toBe("");
  expect(store.listMemoryEntries().map((entry) => entry.title)).toEqual(["Language"]);
  await expect(undoIdleWork(store, requiredFixture(preferences).id)).resolves.toEqual({ ok: false, error: "changed" });

  const later = wire(openMemoryStore(dir));
  await later.coordinator.runOnIdle();
  expect(later.review).not.toHaveBeenCalled();
});

it("does not undo over a profile the person edited since", async () => {
  await save("Language", "Answer in Korean.");
  await wire(store).coordinator.runOnIdle();
  await store.updateUserPreferences("# Mine\n");
  const item = requiredFixture(readIdleWork(store, {}).find(({ kind }) => kind === "preferences"));
  await expect(undoIdleWork(store, item.id)).resolves.toEqual({ ok: false, error: "changed" });
  expect(store.getUserPreferences()).toBe("# Mine\n");
});

it("lists retired memories and end dates with an undo that lasts", async () => {
  const office = requiredFixture((await save("Office", "Third floor.")).entry.id);
  const trip = requiredFixture((await save("Trip", "Away until March.")).entry.id);
  await save("Tone", "Keep it short.");
  const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
  const answer: Answer = (task, prompt, options) => task === "retirement"
    ? JSON.stringify({ v: 1, retire: [{ id: office, reason: "moved", supersededBy: "" }], expire: [{ id: trip, expiresAt }] })
    : goodAnswer(task, prompt, options);
  const { coordinator, review } = wire(store, answer);
  await coordinator.runOnIdle();
  const items = readIdleWork(store, {});
  expect(items).toContainEqual(expect.objectContaining({ kind: "retired", title: "Office", reason: "moved" }));
  expect(items).toContainEqual(expect.objectContaining({ kind: "expiry", title: "Trip", expiresAt }));
  // The overview comes after the retirement, so it is still current.
  expect(review.mock.calls.map(([task]) => task)).toEqual(["retirement", "preference", "consolidation"]);
  expect(store.getPromptLongTermMemoryOverview()).toContain("Overview");

  for (const item of items.filter(({ kind }) => kind === "retired" || kind === "expiry")) {
    await expect(undoIdleWork(store, item.id)).resolves.toMatchObject({ ok: true });
  }
  const notes = store.listMemoryEntries();
  expect(notes.map((note) => note.title)).toContain("Office");
  expect(notes.find((note) => note.title === "Trip")?.expiresAt).toBeUndefined();
  expect([...store.idleWork.keptMemoryIds()].sort()).toEqual([office, trip].sort());
});

const untilAborted = (seen: (signal: AbortSignal) => void): Answer => (_task, _prompt, options) => new Promise((_resolve, reject) => {
  const signal = requiredFixture(options.signal);
  seen(signal);
  signal.addEventListener("abort", () => reject(signal.reason as Error));
});

it("stops the request when the person returns, changes nothing, and keeps going when only the CPU is busy", async () => {
  await save("Language", "Answer in Korean.");
  const before = store.getUserPreferences();
  let signal: AbortSignal | undefined;
  const { scheduler, review } = wire(store, untilAborted((seen) => { signal = seen; }));
  scheduler._testForceTransition("IDLE_SCAN");
  await vi.waitFor(() => expect(signal).toBeDefined());
  scheduler._testForceTransition("RUNNING", "cpu-busy");
  expect(signal?.aborted).toBe(false);
  scheduler._testForceTransition("IDLE_SCAN");
  scheduler._testForceTransition("RUNNING", "conditions no longer met");
  expect(signal?.aborted).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(review).toHaveBeenCalledTimes(1);
  expect(store.getUserPreferences()).toBe(before);
});

it("stops the request on quit", async () => {
  await save("Language", "Answer in Korean.");
  let signal: AbortSignal | undefined;
  const { coordinator } = wire(store, untilAborted((seen) => { signal = seen; }));
  const run = coordinator.runOnIdle();
  await vi.waitFor(() => expect(signal).toBeDefined());
  coordinator.stop();
  await run;
  expect(readIdleWork(store, {})).toEqual([]);
});

it("waits while a turn is running and starts once it ends, in the same absence", async () => {
  await save("Language", "Answer in Korean.");
  let running = true;
  const { scheduler, review, coordinator } = wire(store, goodAnswer, { isWorkRunning: () => running, idleRecheckMs: 10 });
  scheduler._testForceTransition("IDLE_SCAN");
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(review).not.toHaveBeenCalled();
  running = false;
  await vi.waitFor(() => expect(readIdleWork(store, {})).toHaveLength(2));
  coordinator.stop();
});

it("leaves every source note byte for byte and starts again from a damaged record", async () => {
  for (let index = 0; index < 32; index += 1) await save(`Note ${index}`, `Fact number ${index}.`);
  const memories = join(dir, "memories");
  const notes = () => Object.fromEntries(readdirSync(memories).filter((name) => name.startsWith("note-"))
    .map((name) => [name, readFileSync(join(memories, name), "utf-8")]));
  const before = notes();
  expect(Object.keys(before)).toHaveLength(32);
  await wire(store).coordinator.runOnIdle();
  expect(notes()).toEqual(before);
  writeFileSync(join(memories, "idle-work.json"), "{");
  expect(readIdleWork(store, {})).toEqual([]);
  await store.idleWork.keep("a");
  expect([...store.idleWork.keptMemoryIds()]).toEqual(["a"]);
});

it("copies a damaged record aside before the next change, and keeps what it can read", async () => {
  await store.idleWork.keep("a");
  const path = join(dir, "memories", "idle-work.json");
  const damaged = JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), entries: [{ kind: "later" }] });
  for (const [text, kept] of [["{", ["b"]], [damaged, ["a", "b"]]] as const) {
    rmSync(`${path}.damaged.bak`, { force: true });
    writeFileSync(path, text);
    await store.idleWork.keep("b");
    expect([...store.idleWork.keptMemoryIds()]).toEqual(kept);
    expect(readFileSync(`${path}.damaged.bak`, "utf-8")).toBe(text);
  }
});

it("writes nothing while the record cannot be read", async () => {
  const path = join(dir, "memories", "idle-work.json");
  mkdirSync(path, { recursive: true });
  await expect(store.idleWork.keep("b")).rejects.toThrow();
  expect(readdirSync(path)).toEqual([]);
  expect(existsSync(`${path}.damaged.bak`)).toBe(false);
});
