import type { StageEnvelope } from "../shared/workflow-template-types.js";
import { createLogger } from "../lib/logger.js";
import type { StageRunEngineDeps } from "../work-board/workflow/stage-run-engine.js";
import type { ToolSource } from "../tools/types.js";
import { redactRecentlyDeniedText } from "./reviewer/recently-denied-redaction.js";
import type { UnattendedIsolationProof, UnattendedIsolationProfile } from "./unattended-isolation.js";

export interface UnattendedStageEntry {
  runKey: string;
  stageId: string;
  envelope: StageEnvelope;
  workspaceRoot: string;
  readOnly?: true;
  isolation: { proven: boolean; reason?: string; profile?: UnattendedIsolationProfile };
}

type LaneHooks = NonNullable<StageRunEngineDeps["lane"]>;
interface UnattendedDenial {
  sessionId: string;
  code: string;
  call: { toolName: string; source: ToolSource; inputSummary: string };
}
type DeniedListener = (event: UnattendedDenial) => void;
interface StageRegistration {
  entry: UnattendedStageEntry;
  stageSessionId: string;
  prove?: () => UnattendedIsolationProof;
  changesFiles?: () => boolean;
}
const stages = new Map<string, StageRegistration>();
const deniedListeners = new Set<DeniedListener>();
const log = createLogger("unattended-lane");

interface StageAdmission {
  envelope: StageEnvelope;
  workspaceRoot: string;
  /** The files switch of the schedule that started the run, read live. */
  changesFiles?: () => boolean;
  prove?: () => UnattendedIsolationProof;
}
const admissions = new Map<string, StageAdmission>();
const admissionKey = (runKey: string, stageId: string): string => JSON.stringify([runKey, stageId]);

export function activateUnattendedAdmission(runKey: string, stageId: string, admission: StageAdmission): () => void {
  const key = admissionKey(runKey, stageId);
  if (admissions.has(key)) throw new Error("Unattended stage admission already active");
  admissions.set(key, admission);
  return () => { admissions.delete(key); };
}

export function admittedUnattendedStage(runKey: string, stageId: string): StageAdmission | undefined {
  return admissions.get(admissionKey(runKey, stageId));
}

export function reproveUnattendedStages(): void {
  for (const registration of stages.values()) {
    const { entry, prove, stageSessionId } = registration;
    if (!prove || !entry.isolation.proven || stages.get(stageSessionId) !== registration) continue;
    const proof = prove();
    if (!proof.proven) entry.isolation = proof;
  }
}

function registerStage(sessionId: string, registration: StageRegistration): void {
  if (stages.has(sessionId)) throw new Error("Unattended session is already registered");
  stages.set(sessionId, registration);
}

export function registerUnattendedStage(sessionId: string, entry: UnattendedStageEntry): void {
  registerStage(sessionId, { entry, stageSessionId: sessionId });
}

export function inheritUnattendedStage(sessionId: string, parentSessionId: string | undefined): boolean {
  const registration = parentSessionId === undefined ? undefined : stages.get(parentSessionId);
  if (registration === undefined) return false;
  registerStage(sessionId, registration);
  return true;
}

/** Whether the person let this stage's schedule change files. A helper of the stage does not have it. */
export function unattendedStageChangesFiles(sessionId: string | undefined): boolean {
  const registration = sessionId === undefined ? undefined : stages.get(sessionId);
  return registration?.stageSessionId === sessionId && registration?.changesFiles?.() === true;
}

// Keep descendants restricted while their revoked registration awaits cleanup.
export function registeredUnattendedStageOf(sessionId: string | undefined): UnattendedStageEntry | undefined {
  return sessionId === undefined ? undefined : stages.get(sessionId)?.entry;
}

export function unattendedStageOf(sessionId: string | undefined): UnattendedStageEntry | undefined {
  const registration = sessionId === undefined ? undefined : stages.get(sessionId);
  return registration && stages.get(registration.stageSessionId) === registration ? registration.entry : undefined;
}

export class UnattendedShellIsolationError extends Error {
  constructor() {
    super("Unattended shell isolation is unproven");
    this.name = "UnattendedShellIsolationError";
  }
}

const jobProfiles = new Map<string, UnattendedIsolationProfile>();

/** The shell of a job from another of the owner's computers is held to its folder in the same way, until the job is over. */
export function holdJobShellProfile(sessionId: string, profile: UnattendedIsolationProfile): () => void {
  jobProfiles.set(sessionId, profile);
  return () => { jobProfiles.delete(sessionId); };
}

export function unattendedShellProfileOf(sessionId: string | undefined): UnattendedIsolationProfile | undefined {
  const entry = registeredUnattendedStageOf(sessionId);
  if (!entry) return sessionId === undefined ? undefined : jobProfiles.get(sessionId);
  if (unattendedStageOf(sessionId) !== entry || !entry.isolation.proven || !entry.isolation.profile) {
    throw new UnattendedShellIsolationError();
  }
  return entry.isolation.profile;
}

export function endUnattendedStage(sessionId: string): void {
  stages.delete(sessionId);
}

export function onUnattendedDenied(listener: DeniedListener): () => void {
  deniedListeners.add(listener);
  return () => { deniedListeners.delete(listener); };
}

export function reportUnattendedDenial({ sessionId, code, call }: UnattendedDenial): void {
  if (!deniedListeners.size) return;
  const redacted = Object.freeze({
    toolName: redactRecentlyDeniedText(call.toolName, 128),
    source: call.source,
    inputSummary: redactRecentlyDeniedText(call.inputSummary),
  });
  const event = Object.freeze({ sessionId, code, call: redacted });
  for (const listener of deniedListeners) {
    try {
      listener(event);
    } catch {
      log.warn("An unattended denial listener failed");
    }
  }
}

export const unattendedLaneHooks = {
  sessionLinked({ runKey, stageId, sessionId, workspaceRoot }) {
    if (stages.has(sessionId)) return;
    const admission = admittedUnattendedStage(runKey, stageId);
    if (!admission) return;
    if (admission.workspaceRoot !== workspaceRoot) throw new Error("Unattended stage workspace changed before linking");
    const isolation = admission.prove?.();
    if (isolation && !isolation.proven) return { code: "isolation-unproven", reason: isolation.reason };
    registerStage(sessionId, {
      stageSessionId: sessionId,
      entry: {
        runKey, stageId, envelope: admission.envelope, workspaceRoot,
        ...(isolation ? { isolation } : { readOnly: true, isolation: { proven: false } }),
      },
      prove: admission.prove,
      ...(admission.changesFiles ? { changesFiles: admission.changesFiles } : {}),
    });
    return undefined;
  },
  sessionEnded: endUnattendedStage,
  onDenied: onUnattendedDenied,
} satisfies Omit<LaneHooks, "admit">;
