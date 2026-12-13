import { join } from "node:path";
import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { isRecord } from "../shared/is-record.js";
import { FIRST_BOOT_SCENARIO_ID } from "../shared/first-boot-tour.js";
import {
  DEFAULT_TOUR_STATE,
  isGuideMilestoneId,
  isTourScenarioId,
  type GuideMilestoneId,
  type TourScenarioId,
  type TourScenarioState,
  type TourState,
} from "../shared/tour-contract.js";
import { openFeatureNamespace } from "./storage/feature-namespace.js";

const ns = openFeatureNamespace("onboarding", undefined, { role: "ordinary" });
const TOUR_STATE_FILE = "tour-state.v2.json";
const LEGACY_TOUR_STATE_FILE = "tour-state.json";
const LEGACY_SCENARIO_ID = "first-boot-essentials";
const SCENARIO_TIMESTAMP_KEYS = ["seenAt", "completedAt", "dismissedAt"] as const;

type ReadLegacyCompletion = () => boolean;
type ReadPriorUsage = () => Promise<boolean>;
type UpdateTourState = (current: TourState) => TourState;

export class TourStateImportError extends Error {
  constructor(readonly settled: boolean, cause: unknown) {
    super("Unable to import tour state", { cause });
  }
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function readTourFile(name: string): Record<string, unknown> | undefined {
  const path = join(ns.dir, name);
  const input = readAveHomeInputSync(path, { requireRegularFile: true });
  if (input.status === "absent") return undefined;
  if (input.status !== "trusted") throw new Error("Unable to read tour state");

  // Keep damaged files in place so the next read still sees an unknown profile.
  let record: unknown;
  try {
    record = JSON.parse(input.bytes.toString("utf8"));
  } catch {
    throw new Error("Invalid tour state");
  }
  if (!isRecord(record)) throw new Error("Invalid tour state");
  return record;
}

function parseTourState(record: Record<string, unknown>): TourState {
  if (record.schemaVersion !== 2) throw new Error("Invalid tour state");
  const scenarios: TourState["scenarios"] = {};
  for (const [id, input] of Object.entries(isRecord(record.scenarios) ? record.scenarios : {})) {
    if (!isTourScenarioId(id) || !isRecord(input)) continue;
    const scenario: TourScenarioState = {};
    for (const key of SCENARIO_TIMESTAMP_KEYS) {
      const value = input[key];
      if (isTimestamp(value)) scenario[key] = value;
    }
    if (scenario.completedAt && input.source === "inferred") scenario.source = input.source;
    if (Object.keys(scenario).length > 0) scenarios[id] = scenario;
  }

  const guideMilestones: TourState["guideMilestones"] = {};
  for (const [id, input] of Object.entries(isRecord(record.guideMilestones) ? record.guideMilestones : {})) {
    if (isGuideMilestoneId(id) && isRecord(input) && isTimestamp(input.completedAt)) {
      guideMilestones[id] = { completedAt: input.completedAt };
    }
  }
  return {
    ...DEFAULT_TOUR_STATE,
    scenarios,
    guideMilestones,
    guideHidden: typeof record.guideHidden === "boolean" ? record.guideHidden : DEFAULT_TOUR_STATE.guideHidden,
    tipsEnabled: typeof record.tipsEnabled === "boolean" ? record.tipsEnabled : DEFAULT_TOUR_STATE.tipsEnabled,
  };
}

function readLegacyScenarios(record: Record<string, unknown> | undefined): string[] {
  const entries: unknown = record?.completedScenarios;
  return Array.isArray(entries)
    ? [...new Set(entries.filter((entry): entry is string => typeof entry === "string" && entry.length > 0))]
    : [];
}

function mergeWelcomeOutcome(current: TourState, evidence: TourScenarioState): TourState {
  const welcome = current.scenarios[FIRST_BOOT_SCENARIO_ID];
  const completedAt = welcome?.completedAt ?? evidence.completedAt;
  const dismissedAt = evidence.dismissedAt &&
    (!welcome?.dismissedAt || Date.parse(evidence.dismissedAt) > Date.parse(welcome.dismissedAt))
    ? evidence.dismissedAt
    : welcome?.dismissedAt;
  if (completedAt === welcome?.completedAt && dismissedAt === welcome?.dismissedAt) return current;
  const source = welcome?.completedAt ? welcome.source : evidence.source;
  return {
    ...current,
    scenarios: {
      ...current.scenarios,
      [FIRST_BOOT_SCENARIO_ID]: {
        seenAt: welcome?.seenAt ?? dismissedAt ?? completedAt,
        ...(completedAt && { completedAt }),
        ...(dismissedAt && { dismissedAt }),
        ...(source && { source }),
      },
    },
  };
}

function isSettled(state: TourState): boolean {
  const welcome = state.scenarios[FIRST_BOOT_SCENARIO_ID];
  return Boolean(welcome?.completedAt || welcome?.dismissedAt);
}

function legacyMirror(state: TourState, previous: Record<string, unknown> | undefined) {
  const welcome = state.scenarios[FIRST_BOOT_SCENARIO_ID];
  const completedScenarios = readLegacyScenarios(previous);
  if (welcome?.completedAt && !completedScenarios.includes(LEGACY_SCENARIO_ID)) {
    completedScenarios.push(LEGACY_SCENARIO_ID);
  }
  const legacyDismissedAt = isTimestamp(previous?.dismissedAt) ? previous.dismissedAt : null;
  return {
    lastSeenScenario: welcome?.dismissedAt || (welcome && !legacyDismissedAt)
      ? LEGACY_SCENARIO_ID
      : typeof previous?.lastSeenScenario === "string" ? previous.lastSeenScenario : null,
    completedScenarios,
    dismissedAt: welcome?.dismissedAt ?? legacyDismissedAt,
    // The old reader ignores this timestamp. It lets v2 recover inference provenance after an interrupted write.
    ...(welcome?.source === "inferred" && { inferredCompletedAt: welcome.completedAt }),
  };
}

function readLegacyTourFile() {
  const record = readTourFile(LEGACY_TOUR_STATE_FILE);
  if (record && record.schemaVersion !== 2 && ("schemaVersion" in record ||
    !["completedScenarios", "lastSeenScenario", "dismissedAt"].some((key) => Object.hasOwn(record, key)))) {
    throw new Error("Invalid tour state");
  }
  return record;
}

function readAttempt<T>(read: () => T): { value?: T; error?: Error } {
  try {
    return { value: read() };
  } catch (cause) {
    return { error: cause instanceof Error ? cause : new Error("Unable to read tour state", { cause }) };
  }
}

function readPersistedState(readLegacyCompletion: ReadLegacyCompletion) {
  const primary = readAttempt(() => {
    const record = readTourFile(TOUR_STATE_FILE);
    return record ? parseTourState(record) : undefined;
  });
  const legacy = readAttempt(readLegacyTourFile);
  const legacyRecord = legacy.value;
  // Builds that wrote v2 at the old path left state that also participates in recovery.
  const inlineV2 = legacyRecord?.schemaVersion === 2 ? parseTourState(legacyRecord) : undefined;
  const settings = readAttempt(readLegacyCompletion);
  const current = primary.value ?? inlineV2 ?? DEFAULT_TOUR_STATE;
  const legacyCompleted = readLegacyScenarios(legacyRecord).includes(LEGACY_SCENARIO_ID);
  const inferredCompletedAt = legacyCompleted && isTimestamp(legacyRecord?.inferredCompletedAt)
    ? legacyRecord.inferredCompletedAt
    : undefined;
  const legacyDismissedAt = legacyRecord?.lastSeenScenario === LEGACY_SCENARIO_ID && isTimestamp(legacyRecord.dismissedAt)
    ? legacyRecord.dismissedAt
    : undefined;
  const withInline = mergeWelcomeOutcome(current, inlineV2?.scenarios[FIRST_BOOT_SCENARIO_ID] ?? {});
  const state = mergeWelcomeOutcome(withInline, {
    completedAt: inferredCompletedAt ?? (legacyCompleted || settings.value ? new Date().toISOString() : undefined),
    dismissedAt: legacyDismissedAt,
    ...(inferredCompletedAt && { source: "inferred" }),
  });
  const stateExists = Boolean(primary.value || legacyRecord || state !== DEFAULT_TOUR_STATE);
  return {
    state,
    stateExists,
    needsWrite: (!primary.value && stateExists) || state !== current,
    readError: primary.error ?? legacy.error ?? settings.error,
    legacyRecord,
    // Keep the inline v2 fields in the first mirror commit until the canonical file exists.
    inlineMigration: inlineV2 !== undefined && primary.value === undefined,
  };
}

// Serialize across windows. Commit the legacy outcome first so an interruption
// before the canonical write still leaves downgrade readers with the outcome.
let pendingWrite: Promise<unknown> = Promise.resolve();

function transactTourState(readLegacyCompletion: ReadLegacyCompletion, update?: UpdateTourState, readPriorUsage?: ReadPriorUsage) {
  const result = pendingWrite.then(async () => {
    const persisted = readPersistedState(readLegacyCompletion);
    let state = persisted.state;
    if (persisted.readError) {
      // Preserve unreadable files and report whatever the remaining sources proved.
      if (update || !isSettled(state)) throw persisted.readError;
      return { state, stateExists: true, settled: true };
    }
    if (update) {
      state = update(state);
    } else if (!isSettled(state) && await readPriorUsage?.()) {
      state = mergeWelcomeOutcome(state, { completedAt: new Date().toISOString(), source: "inferred" });
    }
    const settled = isSettled(state);
    const writeState = persisted.needsWrite || state !== persisted.state;
    const stateExists = persisted.stateExists || writeState;
    if (stateExists) {
      const previous = persisted.legacyRecord;
      const mirror = legacyMirror(state, previous);
      try {
        if (writeState || previous?.schemaVersion === 2 || previous?.lastSeenScenario !== mirror.lastSeenScenario ||
          previous?.dismissedAt !== mirror.dismissedAt ||
          previous?.inferredCompletedAt !== mirror.inferredCompletedAt ||
          JSON.stringify(previous?.completedScenarios) !== JSON.stringify(mirror.completedScenarios)) {
          await ns.writeJson(LEGACY_TOUR_STATE_FILE, persisted.inlineMigration ? { ...state, ...mirror } : mirror);
        }
        if (writeState) await ns.writeJson(TOUR_STATE_FILE, state);
      } catch (err) {
        if (update) throw err;
        throw new TourStateImportError(settled, err);
      }
    }
    return { state, stateExists, settled };
  });
  pendingWrite = result.catch(() => undefined);
  return result;
}

export function readTourState(readLegacyCompletion: ReadLegacyCompletion, readPriorUsage?: ReadPriorUsage) {
  return transactTourState(readLegacyCompletion, undefined, readPriorUsage);
}

function recordScenarioTimestamp(
  scenarioId: TourScenarioId,
  field: (typeof SCENARIO_TIMESTAMP_KEYS)[number],
  readLegacyCompletion: ReadLegacyCompletion,
): Promise<TourState> {
  return transactTourState(readLegacyCompletion, (current) => {
    const previous = current.scenarios[scenarioId];
    if (previous?.[field]) return current;
    const now = new Date().toISOString();
    return {
      ...current,
      scenarios: {
        ...current.scenarios,
        [scenarioId]: { ...previous, seenAt: previous?.seenAt ?? now, [field]: now },
      },
    };
  }).then(({ state }) => state);
}

export function markScenarioSeen(scenarioId: TourScenarioId, readLegacyCompletion: ReadLegacyCompletion): Promise<TourState> {
  return recordScenarioTimestamp(scenarioId, "seenAt", readLegacyCompletion);
}

export function markScenarioComplete(scenarioId: TourScenarioId, readLegacyCompletion: ReadLegacyCompletion): Promise<TourState> {
  return recordScenarioTimestamp(scenarioId, "completedAt", readLegacyCompletion);
}

export function dismissScenario(scenarioId: TourScenarioId, readLegacyCompletion: ReadLegacyCompletion): Promise<TourState> {
  return recordScenarioTimestamp(scenarioId, "dismissedAt", readLegacyCompletion);
}

export function setGuideHidden(hidden: boolean, readLegacyCompletion: ReadLegacyCompletion): Promise<TourState> {
  return transactTourState(readLegacyCompletion, (current) =>
    current.guideHidden === hidden ? current : { ...current, guideHidden: hidden }).then(({ state }) => state);
}

export function completeGuideMilestone(
  milestoneId: GuideMilestoneId,
  readLegacyCompletion: ReadLegacyCompletion,
): Promise<TourState> {
  return transactTourState(readLegacyCompletion, (current) => {
    if (current.guideMilestones[milestoneId]) return current;
    return {
      ...current,
      guideMilestones: {
        ...current.guideMilestones,
        [milestoneId]: { completedAt: new Date().toISOString() },
      },
    };
  }).then(({ state }) => state);
}
