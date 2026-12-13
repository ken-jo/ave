import { join } from "node:path";
import { openFeatureNamespace, readJsonFileOrEmpty } from "./storage/feature-namespace.js";
import { hasExactKeys, hasOnlyKeys, isRecord, isStringArray } from "../shared/is-record.js";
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

const ns = openFeatureNamespace("onboarding", undefined, { role: "ordinary" });
const TOUR_STATE_FILE = "tour-state.json";
const LEGACY_SCENARIO_ID = "first-boot-essentials";
const SCENARIO_TIMESTAMP_KEYS = ["seenAt", "completedAt", "dismissedAt"];

type ReadLegacyCompletion = () => boolean;
type UpdateTourState = (current: TourState) => TourState;

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isTourState(value: Record<string, unknown>): value is TourState & Record<string, unknown> {
  return value.schemaVersion === 2 &&
    hasExactKeys(value, Object.keys(DEFAULT_TOUR_STATE)) &&
    typeof value.guideHidden === "boolean" &&
    typeof value.tipsEnabled === "boolean" &&
    isRecord(value.scenarios) &&
    Object.entries(value.scenarios).every(([id, state]) =>
      isTourScenarioId(id) && isRecord(state) &&
      hasOnlyKeys(state, SCENARIO_TIMESTAMP_KEYS) && Object.values(state).every(isTimestamp)
    ) &&
    isRecord(value.guideMilestones) &&
    Object.entries(value.guideMilestones).every(([id, state]) =>
      isGuideMilestoneId(id) && isRecord(state) &&
      hasExactKeys(state, ["completedAt"]) && isTimestamp(state.completedAt)
    );
}

function migrateTourState(
  legacy: Record<string, unknown> | undefined,
  readLegacyCompletion: ReadLegacyCompletion,
): TourState {
  const completed =
    (isStringArray(legacy?.completedScenarios) && legacy.completedScenarios.includes(LEGACY_SCENARIO_ID)) ||
    readLegacyCompletion();
  const dismissedAt = legacy?.lastSeenScenario === LEGACY_SCENARIO_ID && isTimestamp(legacy.dismissedAt)
    ? legacy.dismissedAt
    : undefined;
  if (!completed && !dismissedAt) return DEFAULT_TOUR_STATE;

  const completedAt = completed ? new Date().toISOString() : undefined;
  return {
    ...DEFAULT_TOUR_STATE,
    scenarios: {
      [FIRST_BOOT_SCENARIO_ID]: {
        seenAt: dismissedAt ?? completedAt,
        ...(completedAt && { completedAt }),
        ...(dismissedAt && { dismissedAt }),
      },
    },
  };
}

// Reads, imports, and mutations share a queue. A rejection reaches the caller,
// while the next transaction can retry against the last durable state.
let pendingWrite: Promise<unknown> = Promise.resolve();

function transactTourState(
  readLegacyCompletion: ReadLegacyCompletion,
  update?: UpdateTourState,
): Promise<TourState> {
  const result = pendingWrite.then(async () => {
    const raw = await readJsonFileOrEmpty<unknown>(
      join(ns.dir, TOUR_STATE_FILE),
      () => undefined,
      (parsed) => parsed,
    );
    const record = isRecord(raw) ? raw : undefined;
    const stored = record && isTourState(record) ? record : undefined;
    if (raw !== undefined && (!record || ("schemaVersion" in record && !stored))) {
      throw new Error("Invalid tour state");
    }
    const current = stored ?? migrateTourState(record, readLegacyCompletion);
    const next = update ? update(current) : current;
    if (stored ? next !== stored : record !== undefined || next !== DEFAULT_TOUR_STATE) {
      await ns.writeJson(TOUR_STATE_FILE, next);
    }
    return next;
  });
  pendingWrite = result.catch(() => undefined);
  return result;
}

export function readTourState(readLegacyCompletion: ReadLegacyCompletion): Promise<TourState> {
  return transactTourState(readLegacyCompletion);
}

function recordScenarioTimestamp(
  scenarioId: TourScenarioId,
  field: keyof TourScenarioState,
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
  });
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
    current.guideHidden === hidden ? current : { ...current, guideHidden: hidden });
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
  });
}
