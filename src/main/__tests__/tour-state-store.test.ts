import { DEFAULT_TOUR_STATE } from "../../shared/tour-contract.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readTourState,
  markScenarioComplete,
  dismissScenario,
} from "../tour-state-store.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

// POSIX mode checks are skipped on Windows, where these mode bits are not enforced.
const noLegacyCompletion = () => false;

describe("tour-state-store", () => {
  let prevAveHome: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    prevAveHome = process.env.AVE_HOME;
    tempDir = mkdtempSync(join(tmpdir(), "ave-tour-state-"));
    process.env.AVE_HOME = tempDir;
  });

  afterEach(async () => {
    if (prevAveHome === undefined) {
      delete process.env.AVE_HOME;
    } else {
      process.env.AVE_HOME = prevAveHome;
    }
    await cleanupTmpDir(tempDir);
  });

  it("returns the default state when no file exists", async () => {
    const state = await readTourState(noLegacyCompletion);
    expect(state).toEqual(DEFAULT_TOUR_STATE);
  });

  function statePath() {
    return join(tempDir, "onboarding", "tour-state.json");
  }

  function seedTourState(value: unknown) {
    mkdirSync(join(tempDir, "onboarding"), { recursive: true });
    writeFileSync(statePath(), JSON.stringify(value));
  }

  it("round-trips a completion and keeps its first timestamp", async () => {
    const completed = await markScenarioComplete("welcome-v1", noLegacyCompletion);
    expect(completed.scenarios["welcome-v1"]).toEqual({
      seenAt: expect.any(String), completedAt: expect.any(String),
    });
    expect(await markScenarioComplete("welcome-v1", noLegacyCompletion)).toEqual(completed);
    expect(await readTourState(noLegacyCompletion)).toEqual(completed);
  });

  it("starts empty after quarantining corrupt JSON", async () => {
    seedTourState(DEFAULT_TOUR_STATE);
    writeFileSync(statePath(), "{ not valid json");
    expect(await readTourState(noLegacyCompletion)).toEqual(DEFAULT_TOUR_STATE);
    expect(() => statSync(statePath())).toThrow();
  });

  it("creates the namespace and writes private files", async () => {
    const state = await markScenarioComplete("welcome-v1", noLegacyCompletion);
    expect(JSON.parse(readFileSync(statePath(), "utf8"))).toEqual(state);
    if (process.platform === "win32") return;
    expect(statSync(join(tempDir, "onboarding")).mode & 0o777).toBe(0o700);
    expect(statSync(statePath()).mode & 0o777).toBe(0o600);
  });

  it("keeps both scenario dismissals without completing either", async () => {
    const first = await dismissScenario("terminal-tab-v1", noLegacyCompletion);
    const both = await dismissScenario("browser-tab-v1", noLegacyCompletion);
    expect(both.scenarios).toEqual({
      "terminal-tab-v1": first.scenarios["terminal-tab-v1"],
      "browser-tab-v1": { seenAt: expect.any(String), dismissedAt: expect.any(String) },
    });
    expect(first.scenarios["terminal-tab-v1"]).toEqual({
      seenAt: expect.any(String), dismissedAt: expect.any(String),
    });
    expect(await readTourState(noLegacyCompletion)).toEqual(both);
  });

  it("migrates the old tour once and writes only v2", async () => {
    const dismissedAt = "2026-01-01T00:00:00.000Z";
    seedTourState({
      lastSeenScenario: "first-boot-essentials",
      completedScenarios: ["first-boot-essentials", "first-boot-essentials"],
      dismissedAt,
    });
    const imported = await readTourState(noLegacyCompletion);
    expect(imported).toEqual({
      schemaVersion: 2,
      scenarios: { "welcome-v1": { seenAt: dismissedAt, completedAt: expect.any(String), dismissedAt } },
      guideHidden: false,
      guideMilestones: {},
      tipsEnabled: true,
    });
    expect(JSON.parse(readFileSync(statePath(), "utf8"))).toEqual(imported);
    utimesSync(statePath(), new Date(0), new Date(0));
    const before = statSync(statePath()).mtimeMs;
    const legacyEvidence = () => { throw new Error("Legacy evidence read after migration"); };
    expect(await readTourState(legacyEvidence)).toEqual(imported);
    expect(statSync(statePath()).mtimeMs).toBe(before);
  });

  it.each(["first-boot-essentials", "another-tour"])("attributes legacy dismissal when the last seen id is %s", async (lastSeenScenario) => {
    const dismissedAt = "2026-01-01T00:00:00.000Z";
    seedTourState({ lastSeenScenario, completedScenarios: [], dismissedAt });
    expect((await readTourState(noLegacyCompletion)).scenarios).toEqual(lastSeenScenario === "first-boot-essentials"
      ? { "welcome-v1": { seenAt: dismissedAt, dismissedAt } }
      : {});
  });

  it("imports the legacy settings completion even if a mutation arrives before get-state", async () => {
    const state = await dismissScenario("terminal-tab-v1", () => true);
    expect(state.scenarios["welcome-v1"]?.completedAt).toEqual(expect.any(String));
    expect(await readTourState(noLegacyCompletion)).toEqual(state);
  });

  it("fails closed on unsupported versions and permits a later read", async () => {
    seedTourState({ schemaVersion: 3 });
    await expect(readTourState(() => true)).rejects.toThrow("Invalid tour state");
    expect(JSON.parse(readFileSync(statePath(), "utf8"))).toEqual({ schemaVersion: 3 });
    seedTourState(DEFAULT_TOUR_STATE);
    expect(await readTourState(noLegacyCompletion)).toEqual(DEFAULT_TOUR_STATE);
  });

  it("does not create a file with no legacy evidence", async () => {
    expect(await readTourState(() => false)).toEqual(DEFAULT_TOUR_STATE);
    expect(() => statSync(statePath())).toThrow();
  });
});
