import { lstatSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../lib/logger.js";
import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { isRecord } from "../shared/is-record.js";
import { FIRST_BOOT_SCENARIO_ID } from "../shared/first-boot-tour.js";
import {
  APPROVAL_HELP_SCENARIO_ID,
  DEFAULT_TOUR_STATE,
  isGuideMilestoneId,
  isTourScenarioId,
  type GuideMilestoneId,
  type TourScenarioId,
  type TourScenarioState,
  type TourState,
} from "../shared/tour-contract.js";
import { openFeatureNamespace, writeNewNamespaceFile } from "./storage/feature-namespace.js";

const log = createLogger("tour-state");
const ns = openFeatureNamespace("onboarding", undefined, { role: "ordinary" });
const TOUR_STATE_FILE = "tour-state.v2.json";
const LEGACY_TOUR_STATE_FILE = "tour-state.json";
const LEGACY_SCENARIO_ID = "first-boot-essentials";
const SCENARIO_TIMESTAMP_KEYS = ["seenAt", "completedAt", "dismissedAt"] as const;

type ReadLegacyCompletion = () => boolean;
type UpdateTourState = (current: TourState, canonicalReadable: boolean) => TourState;
type ParsedTourFile<T> = { value?: T; damaged?: boolean };

const reportedBackupFailures = new Set<string>();

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

async function preserveDamagedTourFile(name: string, path: string, bytes: Buffer): Promise<void> {
  try {
    // Keep the base name stable across reads and retries. An occupied name
    // can belong to a different damaged input with the same mtime.
    const base = `${name}.corrupt-${Math.trunc(lstatSync(path).mtimeMs)}`;
    for (let counter = 0; ; counter += 1) {
      const backupName = counter === 0 ? base : `${base}-${counter}`;
      const backupPath = join(ns.dir, backupName);
      const entry = lstatSync(backupPath, { throwIfNoEntry: false });
      if (entry) {
        if (!entry.isFile()) continue;
        try {
          const backup = readAveHomeInputSync(backupPath, { requireRegularFile: true });
          if (backup.status === "trusted" && backup.bytes.equals(bytes)) return;
        } catch {
          // A candidate that cannot be compared still owns this name. Try the next suffix.
        }
        continue;
      }
      try {
        await writeNewNamespaceFile(ns, backupName, bytes);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  } catch {
    if (reportedBackupFailures.has(name)) return;
    reportedBackupFailures.add(name);
    log.warn("Unable to preserve damaged tour state");
  }
}

async function readTourFile<T>(
  name: string,
  parse: (record: Record<string, unknown>) => ParsedTourFile<T>,
): Promise<ParsedTourFile<T> & { error?: unknown }> {
  const path = join(ns.dir, name);
  try {
    const input = readAveHomeInputSync(path, { requireRegularFile: true });
    if (input.status === "absent") return {};
    if (input.status !== "trusted") throw new Error("Unable to read tour state");
    let parsed: ParsedTourFile<T>;
    try {
      const record: unknown = JSON.parse(input.bytes.toString("utf8"));
      if (!isRecord(record)) throw new Error("Invalid tour state");
      parsed = parse(record);
    } catch {
      parsed = { damaged: true };
    }
    if (parsed.damaged) await preserveDamagedTourFile(name, path, input.bytes);
    return parsed;
  } catch (error) {
    log.warn("Unable to read tour state");
    return { error };
  }
}

function parseTourState(record: Record<string, unknown>): ParsedTourFile<TourState> {
  if (record.schemaVersion !== 2) throw new Error("Invalid tour state");
  const scenarios: TourState["scenarios"] = {};
  let damaged = (Object.hasOwn(record, "scenarios") && !isRecord(record.scenarios))
    || (Object.hasOwn(record, "tipsEnabled") && typeof record.tipsEnabled !== "boolean");
  for (const [id, input] of Object.entries(isRecord(record.scenarios) ? record.scenarios : {})) {
    if (!isTourScenarioId(id)) continue;
    const checksEligibility = id === FIRST_BOOT_SCENARIO_ID || id === APPROVAL_HELP_SCENARIO_ID;
    if (!isRecord(input)) {
      if (checksEligibility) damaged = true;
      continue;
    }
    const scenario: TourScenarioState = {};
    for (const key of SCENARIO_TIMESTAMP_KEYS) {
      const value = input[key];
      if (isTimestamp(value)) scenario[key] = value;
      else if (checksEligibility && Object.hasOwn(input, key)) damaged = true;
    }
    if (scenario.completedAt && input.source === "inferred") scenario.source = input.source;
    else if (id === APPROVAL_HELP_SCENARIO_ID && Object.hasOwn(input, "source")) damaged = true;
    if (Object.keys(scenario).length > 0) scenarios[id] = scenario;
  }

  const guideMilestones: TourState["guideMilestones"] = {};
  for (const [id, input] of Object.entries(isRecord(record.guideMilestones) ? record.guideMilestones : {})) {
    if (isGuideMilestoneId(id) && isRecord(input) && isTimestamp(input.completedAt)) {
      guideMilestones[id] = { completedAt: input.completedAt };
    }
  }
  return {
    damaged,
    value: {
      ...DEFAULT_TOUR_STATE,
      scenarios,
      guideMilestones,
      guideHidden: typeof record.guideHidden === "boolean" ? record.guideHidden : DEFAULT_TOUR_STATE.guideHidden,
      tipsEnabled: typeof record.tipsEnabled === "boolean" ? record.tipsEnabled : DEFAULT_TOUR_STATE.tipsEnabled,
    },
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
    // Preserve the provenance of completions saved by builds that inferred them from history.
    ...(welcome?.source === "inferred" && { inferredCompletedAt: welcome.completedAt }),
  };
}

function parseLegacyTourFile(record: Record<string, unknown>) {
  if (record.schemaVersion !== 2 && ("schemaVersion" in record ||
    !["completedScenarios", "lastSeenScenario", "dismissedAt"].some((key) => Object.hasOwn(record, key)))) {
    throw new Error("Invalid tour state");
  }
  return { value: record };
}

async function readPersistedState(readLegacyCompletion: ReadLegacyCompletion) {
  const primary = await readTourFile(TOUR_STATE_FILE, parseTourState);
  const legacy = await readTourFile(LEGACY_TOUR_STATE_FILE, parseLegacyTourFile);
  const legacyRecord = legacy.value;
  // Builds that wrote v2 at the old path left state that also participates in recovery.
  const inline = legacyRecord?.schemaVersion === 2 ? parseTourState(legacyRecord) : undefined;
  const inlineV2 = inline?.value;
  const settingsCompleted = readLegacyCompletion();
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
    completedAt: inferredCompletedAt ?? (legacyCompleted || settingsCompleted ? new Date().toISOString() : undefined),
    dismissedAt: legacyDismissedAt,
    ...(inferredCompletedAt && { source: "inferred" }),
  });
  return {
    state,
    legacyCompleted: legacyCompleted || settingsCompleted || Boolean(inlineV2?.scenarios[FIRST_BOOT_SCENARIO_ID]?.completedAt),
    needsMigration: state !== current || (primary.value === undefined && legacyRecord !== undefined),
    primary,
    legacy,
    legacyEligibilityDamaged: primary.value === undefined && (legacy.damaged === true || inline?.damaged === true),
    // Keep the inline v2 fields in the first mirror commit until the canonical file exists.
    inlineMigration: inlineV2 !== undefined && primary.value === undefined,
  };
}

// Serialize across windows. Commit the legacy outcome first so an interruption
// before the canonical write still leaves downgrade readers with the outcome.
let pendingWrite: Promise<unknown> = Promise.resolve();

function queueTourState<T>(operation: () => T | Promise<T>): Promise<T> {
  const result = pendingWrite.then(operation);
  pendingWrite = result.catch(() => undefined);
  return result;
}

function transactTourState(readLegacyCompletion: ReadLegacyCompletion, update?: UpdateTourState, writeOnlyOnChange = false) {
  return queueTourState(async () => {
    const { state: saved, primary, legacy, legacyCompleted, needsMigration, inlineMigration, legacyEligibilityDamaged } =
      await readPersistedState(readLegacyCompletion);
    const canonicalReadable = !primary.damaged && !primary.error && !legacyEligibilityDamaged;
    const readError = primary.error ?? legacy.error;
    if (update && readError) throw readError;
    const state = update ? update(saved, canonicalReadable) : saved;
    if (writeOnlyOnChange && state === saved) return { state, canonicalReadable, legacyCompleted };
    const writeState = update
      ? state !== saved || needsMigration || primary.damaged || legacy.damaged
      : canonicalReadable && needsMigration;
    const salvagedWelcome = primary.damaged ? primary.value?.scenarios[FIRST_BOOT_SCENARIO_ID] : undefined;
    const repairMirror = (canonicalReadable && primary.value !== undefined && !legacy.damaged)
      || Boolean(salvagedWelcome?.completedAt || salvagedWelcome?.dismissedAt);
    if (!readError && (writeState || repairMirror)) {
      const previous = legacy.value;
      const mirror = legacyMirror(state, previous);
      try {
        if (writeState || previous?.schemaVersion === 2 || previous?.lastSeenScenario !== mirror.lastSeenScenario ||
          previous?.dismissedAt !== mirror.dismissedAt ||
          previous?.inferredCompletedAt !== mirror.inferredCompletedAt ||
          JSON.stringify(previous?.completedScenarios) !== JSON.stringify(mirror.completedScenarios)) {
          await ns.writeJson(LEGACY_TOUR_STATE_FILE, inlineMigration ? { ...state, ...mirror } : mirror);
        }
        if (writeState) await ns.writeJson(TOUR_STATE_FILE, state);
      } catch (err) {
        if (update) throw err;
        log.warn("Unable to migrate tour state");
      }
    }
    return { state, canonicalReadable, legacyCompleted };
  });
}

export function readTourState(readLegacyCompletion: ReadLegacyCompletion) {
  return transactTourState(readLegacyCompletion);
}

function recordScenarioTimestamp(
  scenarioId: TourScenarioId,
  field: (typeof SCENARIO_TIMESTAMP_KEYS)[number],
  readLegacyCompletion: ReadLegacyCompletion,
): Promise<TourState> {
  return transactTourState(readLegacyCompletion, (current) => {
    const previous = current.scenarios[scenarioId];
    const now = new Date().toISOString();
    const previousTimestamp = previous?.[field];
    if (previousTimestamp && (field !== "dismissedAt" || Date.parse(previousTimestamp) >= Date.parse(now))) return current;
    return {
      ...current,
      scenarios: {
        ...current.scenarios,
        [scenarioId]: { ...previous, seenAt: previous?.seenAt ?? now, [field]: now },
      },
    };
  }).then(({ state }) => state);
}

type ApprovalHelpClaim = {
  token: string;
  owner: object;
  isCurrent: () => boolean;
};

let approvalHelpClaim: ApprovalHelpClaim | undefined;
let approvalHelpAcknowledged = false;

function canShowApprovalHelp(current: TourState, canonicalReadable: boolean): boolean {
  return canonicalReadable && current.tipsEnabled && !current.scenarios[APPROVAL_HELP_SCENARIO_ID]?.seenAt;
}

export async function claimApprovalHelp(claim: ApprovalHelpClaim, readLegacyCompletion: ReadLegacyCompletion): Promise<{ claimed: boolean; state: TourState }> {
  let claimed = false;
  const { state } = await transactTourState(readLegacyCompletion, (current, canonicalReadable) => {
    if (approvalHelpClaim && !approvalHelpClaim.isCurrent()) approvalHelpClaim = undefined;
    if (!approvalHelpClaim && !approvalHelpAcknowledged && claim.isCurrent() && canShowApprovalHelp(current, canonicalReadable)) {
      approvalHelpClaim = claim;
      claimed = true;
    }
    return current;
  }, true);
  return { claimed, state };
}

export async function ackApprovalHelp(token: string, owner: object, readLegacyCompletion: ReadLegacyCompletion): Promise<{ acknowledged: boolean; state: TourState }> {
  let acknowledged = false;
  const { state } = await transactTourState(readLegacyCompletion, (current, canonicalReadable) => {
    if (approvalHelpClaim?.token !== token || approvalHelpClaim.owner !== owner) return current;
    const claim = approvalHelpClaim;
    approvalHelpClaim = undefined;
    if (!claim.isCurrent() || !canShowApprovalHelp(current, canonicalReadable)) return current;
    // A visible lesson uses the launch budget even if persisting the timestamp fails.
    acknowledged = approvalHelpAcknowledged = true;
    return {
      ...current,
      scenarios: {
        ...current.scenarios,
        [APPROVAL_HELP_SCENARIO_ID]: { ...current.scenarios[APPROVAL_HELP_SCENARIO_ID], seenAt: new Date().toISOString() },
      },
    };
  }, true);
  return { acknowledged, state };
}

export function releaseApprovalHelp(token: string, owner: object): Promise<void> {
  return queueTourState(() => {
    if (approvalHelpClaim?.token === token && approvalHelpClaim.owner === owner) approvalHelpClaim = undefined;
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
