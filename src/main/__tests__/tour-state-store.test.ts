import { DEFAULT_TOUR_STATE } from "../../shared/tour-contract.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readTourState as readStoredTourState,
  markScenarioComplete,
  dismissScenario,
} from "../tour-state-store.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

// POSIX mode checks are skipped on Windows, where these mode bits are not enforced.
const noLegacyCompletion = () => false;

async function readTourState(readLegacyCompletion: () => boolean) {
  return (await readStoredTourState(readLegacyCompletion)).state;
}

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

  function v2Path() {
    return join(tempDir, "onboarding", "tour-state.v2.json");
  }

  function seedTourState(value: unknown, path = statePath()) {
    mkdirSync(join(tempDir, "onboarding"), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  }

  it("round-trips a completion and keeps its first timestamp", async () => {
    const completed = await markScenarioComplete("welcome-v1", noLegacyCompletion);
    expect(completed.scenarios["welcome-v1"]).toEqual({
      seenAt: expect.any(String), completedAt: expect.any(String),
    });
    expect(await markScenarioComplete("welcome-v1", noLegacyCompletion)).toEqual(completed);
    expect(await readTourState(noLegacyCompletion)).toEqual(completed);
  });

  it("treats a corrupt mirror as no evidence on repeated reads", async () => {
    seedTourState(DEFAULT_TOUR_STATE, v2Path());
    writeFileSync(statePath(), "{ not valid json");
    expect(await readStoredTourState(noLegacyCompletion)).toMatchObject({ state: DEFAULT_TOUR_STATE, canonicalReadable: true });
    expect(await readTourState(noLegacyCompletion)).toEqual(DEFAULT_TOUR_STATE);
  });

  it("recovers valid completion evidence from a mixed legacy array", async () => {
    const record = { completedScenarios: ["first-boot-essentials", null, "another-tour"] };
    seedTourState(record);
    expect(await readStoredTourState(noLegacyCompletion)).toMatchObject({
      canonicalReadable: false,
      state: { tipsEnabled: false, scenarios: { "welcome-v1": { completedAt: expect.any(String) } } },
    });
    expect(JSON.parse(readFileSync(statePath(), "utf8"))).toEqual(record);
    expect(() => statSync(v2Path())).toThrow();
  });

  it("keeps good v2 fields when preferences and individual records are damaged", async () => {
    const completedAt = "2026-01-01T00:00:00.000Z";
    seedTourState({
      schemaVersion: 2,
      guideHidden: "invalid",
      scenarios: {
        "welcome-v1": { completedAt, seenAt: null },
        "browser-tab-v1": { dismissedAt: "invalid" },
      },
      guideMilestones: { "first-reply": { completedAt }, "provider-ready": { completedAt: false } },
    });
    expect(await readTourState(() => true)).toEqual({
      ...DEFAULT_TOUR_STATE,
      tipsEnabled: false,
      scenarios: { "welcome-v1": { completedAt } },
      guideMilestones: { "first-reply": { completedAt } },
    });
  });

  it.each(["dismiss", "complete"] as const)("merges a downgrade %s and keeps v2 state", async (outcome) => {
    const timestamp = "2026-01-01T00:00:00.000Z";
    const previous = {
      ...DEFAULT_TOUR_STATE,
      guideHidden: true,
      tipsEnabled: false,
      scenarios: {
        "terminal-tab-v1": { seenAt: timestamp },
        ...(outcome === "dismiss" && { "welcome-v1": { completedAt: timestamp } }),
      },
      guideMilestones: { "first-reply": { completedAt: timestamp } },
    };
    // A build that stored v2 at the old path can also be upgraded.
    seedTourState(previous);
    const upgraded = await readTourState(noLegacyCompletion);
    expect(upgraded.tipsEnabled).toBe(false);
    const legacy = JSON.parse(readFileSync(statePath(), "utf8"));
    expect(legacy).toMatchObject({
      lastSeenScenario: outcome === "dismiss" ? "first-boot-essentials" : null,
      completedScenarios: outcome === "dismiss" ? ["first-boot-essentials"] : [],
      dismissedAt: null,
    });

    // Apply the old writer's completion or dismissal update to the state it reads.
    seedTourState({
      ...legacy,
      lastSeenScenario: "first-boot-essentials",
      ...(outcome === "dismiss" ? { dismissedAt: timestamp } : { completedScenarios: ["first-boot-essentials"] }),
    });
    const later = new Date(Date.now() + 1000);
    utimesSync(statePath(), later, later);
    const reupgraded = await readTourState(noLegacyCompletion);
    expect(reupgraded).toEqual({
      ...upgraded,
      scenarios: {
        ...upgraded.scenarios,
        "welcome-v1": outcome === "dismiss"
          ? { completedAt: timestamp, seenAt: timestamp, dismissedAt: timestamp }
          : { completedAt: expect.any(String), seenAt: expect.any(String) },
      },
    });
    expect(await readTourState(noLegacyCompletion)).toEqual(reupgraded);
  });

  it("keeps legacy completion even when a newer v2 file has a damaged outcome", async () => {
    seedTourState({ completedScenarios: ["first-boot-essentials"] });
    utimesSync(statePath(), new Date(0), new Date(0));
    seedTourState({
      ...DEFAULT_TOUR_STATE,
      guideHidden: true,
      scenarios: { "welcome-v1": { completedAt: "invalid" } },
    }, v2Path());

    expect(await readStoredTourState(noLegacyCompletion)).toMatchObject({
      legacyCompleted: true,
      state: { guideHidden: true, scenarios: { "welcome-v1": { completedAt: expect.any(String) } } },
    });
    expect(JSON.parse(readFileSync(statePath(), "utf8")).completedScenarios).toEqual(["first-boot-essentials"]);
  });

  it.each(["legacy completion", "legacy dismissal", "settings"] as const)(
    "reads Welcome evidence from %s after v2 is truncated", async (evidence) => {
      const dismissedAt = "2026-02-01T00:00:00.000Z";
      seedTourState(DEFAULT_TOUR_STATE, v2Path());
      writeFileSync(v2Path(), "{");
      if (evidence === "legacy completion") seedTourState({ completedScenarios: ["first-boot-essentials"] });
      if (evidence === "legacy dismissal") seedTourState({ lastSeenScenario: "first-boot-essentials", dismissedAt });
      expect(await readStoredTourState(() => evidence === "settings")).toMatchObject({
        canonicalReadable: false,
        state: { scenarios: { "welcome-v1": evidence === "legacy dismissal"
          ? { dismissedAt } : { completedAt: expect.any(String) } } },
      });
      expect(readFileSync(v2Path(), "utf8")).toBe("{");
    },
  );

  it("unions settings completion and the newest dismissal even when file mtimes tie", async () => {
    const older = "2026-01-01T00:00:00.000Z";
    const newer = "2026-02-01T00:00:00.000Z";
    seedTourState({ ...DEFAULT_TOUR_STATE, scenarios: { "welcome-v1": { dismissedAt: older } } }, v2Path());
    seedTourState({ lastSeenScenario: "first-boot-essentials", dismissedAt: newer });
    for (const path of [statePath(), v2Path()]) utimesSync(path, new Date(older), new Date(older));
    expect(await readStoredTourState(() => true)).toMatchObject({
      legacyCompleted: true,
      state: { scenarios: { "welcome-v1": { completedAt: expect.any(String), dismissedAt: newer } } },
    });
  });

  it("can read the authoritative completion when the legacy mirror is corrupt", async () => {
    const completed = await markScenarioComplete("welcome-v1", noLegacyCompletion);
    writeFileSync(statePath(), "{ corrupt mirror");
    expect(await readStoredTourState(noLegacyCompletion)).toMatchObject({ state: completed, canonicalReadable: true });
    expect(await readTourState(noLegacyCompletion)).toEqual(completed);
  });

  it("creates the namespace and writes private files", async () => {
    const state = await markScenarioComplete("welcome-v1", noLegacyCompletion);
    expect(JSON.parse(readFileSync(v2Path(), "utf8"))).toEqual(state);
    if (process.platform === "win32") return;
    expect(statSync(join(tempDir, "onboarding")).mode & 0o777).toBe(0o700);
    expect(statSync(statePath()).mode & 0o777).toBe(0o600);
    expect(statSync(v2Path()).mode & 0o777).toBe(0o600);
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

  it("migrates the old tour once and keeps the legacy mirror", async () => {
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
    expect(JSON.parse(readFileSync(v2Path(), "utf8"))).toEqual(imported);
    expect(JSON.parse(readFileSync(statePath(), "utf8"))).toEqual({
      lastSeenScenario: "first-boot-essentials",
      completedScenarios: ["first-boot-essentials"],
      dismissedAt,
    });
    utimesSync(statePath(), new Date(0), new Date(0));
    const before = statSync(statePath()).mtimeMs;
    expect(await readTourState(() => true)).toEqual(imported);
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

  it("preserves an unsupported canonical version until it is replaced by a readable file", async () => {
    seedTourState({ schemaVersion: 3 }, v2Path());
    expect(await readStoredTourState(noLegacyCompletion)).toMatchObject({ canonicalReadable: false });
    expect(await readStoredTourState(() => true)).toMatchObject({ canonicalReadable: false, legacyCompleted: true });
    expect(JSON.parse(readFileSync(v2Path(), "utf8"))).toEqual({ schemaVersion: 3 });
    seedTourState(DEFAULT_TOUR_STATE, v2Path());
    expect(await readTourState(noLegacyCompletion)).toEqual(DEFAULT_TOUR_STATE);
  });

  it("does not create a file with no legacy evidence", async () => {
    expect(await readTourState(() => false)).toEqual(DEFAULT_TOUR_STATE);
    expect(() => statSync(statePath())).toThrow();
    expect(() => statSync(v2Path())).toThrow();
  });
});
