import { statSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../lib/logger.js";
import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { errorMessage } from "../shared/error-message.js";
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

const log = createLogger("tour-state");
const ns = openFeatureNamespace("onboarding", undefined, { role: "ordinary" });
const TOUR_STATE_FILE = "tour-state.v2.json";
const LEGACY_TOUR_STATE_FILE = "tour-state.json";
const LEGACY_SCENARIO_ID = "first-boot-essentials";
const SCENARIO_TIMESTAMP_KEYS = ["seenAt", "completedAt", "dismissedAt"] as const;

type ReadLegacyCompletion = () => boolean;
type UpdateTourState = (current: TourState) => TourState;

export class TourStateImportError extends Error {
  constructor(readonly welcomeSettled: boolean, cause: unknown) {
    super("Unable to import tour state", { cause });
  }
}

interface StoredTourFile {
  record: Record<string, unknown>;
  mtimeMs: number;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function readTourFile(name: string): StoredTourFile | undefined {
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
  return { record, mtimeMs: statSync(path).mtimeMs };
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

function mergeWelcomeOutcome(
  current: TourState,
  legacy: StoredTourFile | undefined,
  completed: boolean,
): TourState {
  const welcome = current.scenarios[FIRST_BOOT_SCENARIO_ID];
  const completedAt = welcome?.completedAt ?? (completed ? new Date(legacy?.mtimeMs ?? Date.now()).toISOString() : undefined);
  const record = legacy?.record;
  const legacyDismissedAt = record?.lastSeenScenario === LEGACY_SCENARIO_ID && isTimestamp(record.dismissedAt)
    ? record.dismissedAt
    : undefined;
  const dismissedAt = legacyDismissedAt &&
    (!welcome?.dismissedAt || Date.parse(legacyDismissedAt) > Date.parse(welcome.dismissedAt))
    ? legacyDismissedAt
    : welcome?.dismissedAt;
  if (completedAt === welcome?.completedAt && dismissedAt === welcome?.dismissedAt) return current;
  return {
    ...current,
    scenarios: {
      ...current.scenarios,
      [FIRST_BOOT_SCENARIO_ID]: {
        seenAt: welcome?.seenAt ?? dismissedAt ?? completedAt,
        ...(completedAt && { completedAt }),
        ...(dismissedAt && { dismissedAt }),
      },
    },
  };
}

function legacyMirror(state: TourState, legacyScenarios: string[]) {
  const welcome = state.scenarios[FIRST_BOOT_SCENARIO_ID];
  const completedScenarios = welcome?.completedAt
    ? [...new Set([...legacyScenarios, LEGACY_SCENARIO_ID])]
    : legacyScenarios.filter((id) => id !== LEGACY_SCENARIO_ID);
  return {
    lastSeenScenario: welcome ? LEGACY_SCENARIO_ID : null,
    completedScenarios,
    dismissedAt: welcome?.dismissedAt ?? null,
  };
}

function readLegacyTourFile(): StoredTourFile | undefined {
  const legacy = readTourFile(LEGACY_TOUR_STATE_FILE);
  if (legacy && legacy.record.schemaVersion !== 2 && ("schemaVersion" in legacy.record ||
    !["completedScenarios", "lastSeenScenario", "dismissedAt"].some((key) => Object.hasOwn(legacy.record, key)))) {
    throw new Error("Invalid tour state");
  }
  return legacy;
}

function readPersistedState(readLegacyCompletion: ReadLegacyCompletion) {
  const primary = readTourFile(TOUR_STATE_FILE);
  const primaryState = primary ? parseTourState(primary.record) : undefined;
  let legacyFile: StoredTourFile | undefined;
  let legacyUnavailable = false;
  try {
    legacyFile = readLegacyTourFile();
  } catch (err) {
    if (!primaryState) throw err;
    legacyUnavailable = true;
    log.warn({ err: errorMessage(err) }, "Unable to read legacy tour state");
  }
  // Earlier v2 builds stored their authoritative record at the old path.
  const inlineV2 = legacyFile?.record.schemaVersion === 2 ? legacyFile : undefined;
  const legacy = inlineV2 ? undefined : legacyFile;
  const stored = primary ?? inlineV2;
  const current = primaryState ?? (inlineV2 ? parseTourState(inlineV2.record) : DEFAULT_TOUR_STATE);
  const legacyScenarios = readLegacyScenarios(legacy?.record);
  const mayMergeLegacy = !stored || (legacy && legacy.mtimeMs > stored.mtimeMs);
  const state = mayMergeLegacy
    ? mergeWelcomeOutcome(current, legacy, legacyScenarios.includes(LEGACY_SCENARIO_ID) || (!stored && readLegacyCompletion()))
    : current;
  return {
    state,
    stateExists: Boolean(stored || legacy || state !== DEFAULT_TOUR_STATE),
    needsWrite: (!primary && Boolean(stored || legacy)) || state !== current,
    legacyUnavailable,
    legacyRecord: legacy?.record,
    legacyScenarios,
  };
}

// Queue reads and writes across windows. Commit v2 first so a failed canonical
// write cannot publish an outcome to older builds. An interrupted mirror is
// repaired from the committed state on the next access.
let pendingWrite: Promise<unknown> = Promise.resolve();

function transactTourState(readLegacyCompletion: ReadLegacyCompletion, update?: UpdateTourState) {
  const result = pendingWrite.then(async () => {
    const persisted = readPersistedState(readLegacyCompletion);
    const state = update ? update(persisted.state) : persisted.state;
    const writeState = persisted.needsWrite || state !== persisted.state;
    const stateExists = persisted.stateExists || writeState;
    if (writeState) {
      try {
        await ns.writeJson(TOUR_STATE_FILE, state);
      } catch (err) {
        if (update) throw err;
        const welcome = state.scenarios[FIRST_BOOT_SCENARIO_ID];
        throw new TourStateImportError(Boolean(welcome?.completedAt || welcome?.dismissedAt), err);
      }
    }

    if (stateExists && (writeState || !persisted.legacyUnavailable)) {
      const mirror = legacyMirror(state, persisted.legacyScenarios);
      const previous = persisted.legacyRecord;
      if (writeState || previous?.lastSeenScenario !== mirror.lastSeenScenario ||
        previous?.dismissedAt !== mirror.dismissedAt ||
        JSON.stringify(previous?.completedScenarios) !== JSON.stringify(mirror.completedScenarios)) {
        try {
          await ns.writeJson(LEGACY_TOUR_STATE_FILE, mirror);
        } catch (err) {
          log.warn({ err: errorMessage(err) }, "Unable to mirror tour state for older builds");
        }
      }
    }
    return { state, stateExists };
  });
  pendingWrite = result.catch(() => undefined);
  return result;
}

export function readTourState(readLegacyCompletion: ReadLegacyCompletion) {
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
