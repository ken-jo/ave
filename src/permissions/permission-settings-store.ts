// Absent additionalDirectories means host defaults only, never silent allow; callers compose through buildAllowedScope (docs/architecture/permission-policy-design.md).
import { withLocalityDecision } from "../shared/local-path-io.js";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve as pathResolve } from "node:path";
import { isCommittedAtomicWriteError } from "../lib/atomic-file.js";
import { createLogger } from "../lib/logger.js";
import { assertAveHomeRootWritable, aveHome, aveHomeConfigurationDirectory, AveHomeConfigurationUntrustedError, configurationHomeForFile, isAveHomeConfigurationAuthorityAbsent } from "../shared/ave-home.js";
import { parseConfigurationObject } from "../shared/configuration-document.js";
import { readAveHomeConfigurationFile, readAveHomeRestrictionSource, replaceOwnerConfigurationFileIf, resolveConfigurationFile, withAveHomeConfigurationWrite, writeOwnerConfigurationFile } from "../shared/ave-home-configuration-access.js";
import { canonicalizePathForMatch, caseFoldForMatch } from "./sensitive-paths.js";
import { UUID_PATTERN } from "../shared/uuid.js";
import { isWindowsPathAtOrUnder } from "../shared/windows-path-containment.js";
import { migrateStoredExecutionMode, type ExecutionMode } from "../shared/permission-mode.js";
import { isLLMVendor } from "../shared/llm-vendor-defaults.js";
import { isSystemSubagentModelRef, type SystemSubagentModelRef } from "../shared/system-subagent-model.js";
import { ApprovalPersistenceError, refreshApprovalPersistence, type ApprovalPersistenceGuard } from "./approval-persistence-guard.js";
import {
  PluginDirectoryReadGrantError,
  type DirectoryReadSupervisorIdentity,
  type PluginDirectoryReadGrant,
  type PluginDirectoryReadGrantDirectory,
  type PluginDirectoryReadGrantPrincipal,
} from "./plugin-directory-read-grant-types.js";
import { windowsDirectoryReadBootIdentifier } from "./windows-directory-read-supervisor.js";
import {
  JudgeSettingsError,
  normalizeJudgeSettings,
  serializeJudgeSettings,
  validateJudgeSettings,
  type JudgeModelCatalog,
  type JudgeSettings,
  type NormalizedJudgeSettings,
} from "./judge/judge-settings.js";

const log = createLogger("permission-settings");

async function withPermissionSettingsWrite<T>(path: string, callback: (filePath: string) => Promise<T>): Promise<T> {
  return withAveHomeConfigurationWrite(path, callback);
}

function assertWorkspaceAuthorityWritable(path: string): void {
  if (process.platform !== "win32") return;
  const home = configurationHomeForFile(path);
  if (home !== undefined) assertAveHomeRootWritable(home, path);
}

// Disabled bypasses automatic review; model review composes with deterministic safety evidence.
export type ReviewerMode = "disabled" | "llm";
export type ReviewerFallbackOnError = "deny" | "rule";

// Permission policy `permissions.reviewer` block. The reviewer's model is not stored here: it is `permissions.judge.model` (unset follows the active chat model). Files written by older builds may still carry `provider`/`model` keys; the read normalizer drops them and the next save writes the block without them. Defaults: fallbackOnError="deny".
export interface ReviewerSettingsBlock {
  mode: ReviewerMode;
  fallbackOnError: ReviewerFallbackOnError;
}

export interface PermissionSettingsBlock {
  additionalDirectories: string[];
  // Read fencing defaults off: sensitive-path denies protect secrets while directory lists bound changes. Keep the deployment override hand-editable without a settings control that implies additional secret protection.
  blockReadsOutsideWorkingDirectories: boolean;
  pendingWorkspaceRootRemovals: PendingWorkspaceRootRemoval[];
  reviewer: ReviewerSettingsBlock;
  // Present only between the two writes of a durable mode change; boot finishes it before any reader uses the mode.
  pendingModeChange?: PendingPermissionModeChange;
}

/**
 * Durable forward-only journal for one mode change. The execution mode lives in the permissions file and the reviewer mode
 * here, so one atomic write records the new reviewer mode together with this intent; the mode file is written next, and the
 * intent is cleared last. A restart that finds the intent writes its execution mode, so the pair on disk never disagrees.
 */
export interface PendingPermissionModeChange {
  operationId: string;
  executionMode: ExecutionMode;
  reviewerMode: ReviewerMode;
}

// Durable forward-only cleanup journal for a removed workspace root.
export interface PendingWorkspaceRootRemoval {
  operationId: string;
  storedPath: string;
  runtimePath: string;
  requestedAt: string;
  source: string;
}

// What a read could NOT interpret in the on-disk file. The settings file is an external boundary: it is hand-editable, it is restored from backups, and a half-written predecessor of the atomic writer could survive a crash. None of that may be answered by pretending the user simply has no projects — "we could not read your settings" and "you have no extra directories" are different facts and the UI owes the user the first one. So a read reports the condition here instead of erasing it, and the file itself is left byte-for-byte as it was found.
export type PermissionSettingsFault =
  | {
      kind: "reviewer-mode-invalid";
      filePath: string;
      detail: string;
    }
  | {
      // The whole file failed to parse. No grant in it can be honoured.
      kind: "file-unreadable";
      filePath: string;
      detail: string;
    }
  | {
      // The mode-change journal could not be interpreted, so the stored execution and reviewer modes may disagree.
      kind: "pending-mode-change-malformed";
      filePath: string;
    }
  | {
      // Individual cleanup-journal entries failed validation.
      kind: "pending-removals-malformed";
      filePath: string;
      // How many entries were kept on disk but not interpreted.
      entries: number;
    };

export interface PermissionSettingsFile {
  permissions: PermissionSettingsBlock;
  // A reviewer-only fault preserves readable directory policy while disabling automatic review. Whole-file faults retain deny-shaped defaults; display callers surface the fault.
  fault: PermissionSettingsFault | null;
}

// A write path found the settings file unparseable. Merging into `{}` instead would let the next write replace every unrelated top-level key the user has in that file, so a write refuses. The file is left untouched for a hand-repair or a restore.
export class PermissionSettingsUnreadableError extends Error {
  readonly code = "settings-unreadable";
  constructor(
    readonly filePath: string,
    readonly detail: string,
    options?: { cause?: unknown },
  ) {
    super(`permission settings at ${filePath} are unreadable: ${detail}`, options);
    this.name = "PermissionSettingsUnreadableError";
  }
}

const DEFAULT_REVIEWER: ReviewerSettingsBlock = {
  // Default to model review; absent provider credentials visibly degrade to rules and rewire back after configuration. Automatic review permits LOW/MEDIUM; HIGH offers the model its bounded denial choices. Host-proven sandbox-contained plugin writes remain LOW in either classifier.
  mode: "llm",
  fallbackOnError: "deny",
};


const DEFAULT_FILE: PermissionSettingsFile = {
  permissions: {
    additionalDirectories: [],
    // Also the value an UNREADABLE file falls back to, and deliberately not the fenced one. The deny-shape this file owes on a fault is "no directory was granted", and that is `additionalDirectories: []` above. Host credential reads are admission-denied outside this file, so fencing them here would withdraw no protection a fault put at risk.
    blockReadsOutsideWorkingDirectories: false,
    pendingWorkspaceRootRemovals: [],
    reviewer: { ...DEFAULT_REVIEWER },
  },
  fault: null,
};

const REVIEWER_MODES: ReadonlySet<ReviewerMode> = new Set([
  "disabled",
  "llm",
]);
const REVIEWER_FALLBACKS: ReadonlySet<ReviewerFallbackOnError> = new Set(["deny", "rule"]);

export const PERMISSION_SETTINGS_FILENAME = "settings.json";

export function permissionSettingsPath(home = aveHome()): string {
  return pathResolve(aveHomeConfigurationDirectory(home), PERMISSION_SETTINGS_FILENAME);
}

// Unreadable settings and invalid reviewer modes expose faults without rewriting the file.
export function readPermissionSettings(pathOverride?: string): PermissionSettingsFile {
  const filePath = resolveConfigurationFile(pathOverride ?? permissionSettingsPath());
  let parsed: Record<string, unknown>;
  try {
    const bytes = readAveHomeConfigurationFile(pathOverride ?? permissionSettingsPath());
    if (bytes === undefined) return withRestrictionOverlay(structuredClone(DEFAULT_FILE), filePath);
    parsed = parseConfigurationObject(bytes.toString("utf8"), true);
    assertPermissionContainer(parsed);
  } catch (err) {
    if (err instanceof AveHomeConfigurationUntrustedError) throw err;
    const detail = (err as Error).message;
    log.error(
      "permission settings at %s are unreadable: %s — file preserved untouched, no directories granted",
      filePath,
      detail,
    );
    return {
      ...structuredClone(DEFAULT_FILE),
      fault: { kind: "file-unreadable", filePath, detail },
    };
  }
  return normalizePermissionSettings(parsed, filePath);
}

// A reviewer choice the user made in this run while the settings store refuses writes (a refused home that never committed
// `config/`). It is in-memory, applies only over the absent view, and is never written.
let sessionReviewerPatch: Partial<ReviewerSettingsBlock> = {};

/** Apply a reviewer choice for this run only, because the settings store reads as absent and refuses writes. */
export function setSessionReviewerSettings(patch: Partial<ReviewerSettingsBlock>, pathOverride?: string): ReviewerSettingsBlock {
  const filePath = resolveConfigurationFile(pathOverride ?? permissionSettingsPath());
  if (!isAveHomeConfigurationAuthorityAbsent(configurationHomeForFile(filePath) ?? filePath)) {
    throw new Error("Session reviewer settings apply only while the settings store reads as absent");
  }
  sessionReviewerPatch = { ...sessionReviewerPatch, ...patch };
  return readPermissionSettings(pathOverride).permissions.reviewer;
}

/** Test teardown only. */
export function _resetSessionReviewerSettingsForTest(): void {
  sessionReviewerPatch = {};
}

// Settings that read as absent (a refused home's unverified root file) still apply the closed restriction overlay: only
// `permissions.blockReadsOutsideWorkingDirectories`, and only as `true`. Directories, reviewer and judge settings never apply,
// and a file that does not parse applies nothing.
function withRestrictionOverlay(file: PermissionSettingsFile, filePath: string): PermissionSettingsFile {
  if (isAveHomeConfigurationAuthorityAbsent(configurationHomeForFile(filePath) ?? filePath)) {
    file.permissions.reviewer = { ...file.permissions.reviewer, ...sessionReviewerPatch };
  }
  const bytes = readAveHomeRestrictionSource(filePath);
  if (bytes === undefined) return file;
  let blockReads: unknown;
  try { blockReads = (parseConfigurationObject(bytes.toString("utf8"), true).permissions as Record<string, unknown> | undefined)?.blockReadsOutsideWorkingDirectories; }
  catch { return file; }
  if (blockReads === true) file.permissions.blockReadsOutsideWorkingDirectories = true;
  return file;
}

// Preserve empty legacy documents; reject non-object roots before callers merge fields.
function assertPermissionContainer(document: Record<string, unknown>): void {
  const permissions = document.permissions;
  if (permissions !== undefined && (!permissions || typeof permissions !== "object" || Array.isArray(permissions))) {
    throw new Error("Permissions settings must be an object; repair or restore the settings file.");
  }
}

function readSettingsDocument(filePath: string, allowEmpty = true): Record<string, unknown> {
  filePath = resolveConfigurationFile(filePath);
  const bytes = readAveHomeConfigurationFile(filePath);
  if (bytes === undefined) {
    const error: NodeJS.ErrnoException = new Error("Configuration file does not exist");
    error.code = "ENOENT";
    throw error;
  }
  const document = parseConfigurationObject(bytes.toString("utf8"), allowEmpty);
  assertPermissionContainer(document);
  return document;
}

// Read the settings object a write path is about to merge into. Refusing an unparseable file is the whole point: the previous `catch {}` here merged into an empty object, so the next successful write replaced the user's entire settings document — every unrelated top-level key included — with whatever that one mutation happened to hold.
function readSettingsObjectForUpdate(filePath: string): Record<string, unknown> {
  try {
    return readSettingsDocument(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    if (err instanceof AveHomeConfigurationUntrustedError) throw err;
    throw new PermissionSettingsUnreadableError(filePath, (err as Error).message, { cause: err });
  }
}

// Normalize an arbitrary parsed JSON value into a valid PermissionSettingsFile. Only `permissions.additionalDirectories` is accepted as the persisted directory SOT.
export function normalizePermissionSettings(
  parsed: Record<string, unknown>,
  filePath: string,
): PermissionSettingsFile {
  const perm = (parsed.permissions ?? {}) as Record<string, unknown>;
  const journal = partitionPendingWorkspaceRootRemovals(perm.pendingWorkspaceRootRemovals);
  const pendingWorkspaceRootRemovals = journal.intents;
  if (journal.malformed.length > 0) {
    log.error(
      "permissions.pendingWorkspaceRootRemovals in %s holds %d entry/entries that could not be interpreted — kept on disk, skipped at runtime",
      filePath,
      journal.malformed.length,
    );
  }
  // Every readable path in a damaged removal intent masks that root even if the intent cannot be acted on; readable intents block adds, but malformed-only roots can be added then masked until journal repair. Entries naming no path mask nothing and must surface a fault.
  // The journal provides crash recovery, not tamper evidence: clearing it alone cannot restore roots already removed from additionalDirectories, while hand edits can restore both the list and journal. Do not erase unrelated grants because one unreadable entry names nothing.
  const pendingPaths = [
    ...pendingWorkspaceRootRemovals.map((intent) => intent.runtimePath),
    ...journal.malformed.flatMap((entry) => {
      if (entry === null || typeof entry !== "object") return [];
      const value = entry as Record<string, unknown>;
      return [value.runtimePath, value.storedPath].filter(
        (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
      );
    }),
  ];
  const dirs = withLocalityDecision(() => {
    const pendingKeys = new Set(
      pendingPaths.flatMap((path) => {
        const key = allowedDirectoryKey(path);
        return key === null ? [] : [key];
      }),
    );
    const additional = perm.additionalDirectories;
    let directories: string[] = [];
    if (Array.isArray(additional)) {
      directories = additional.filter((s): s is string => {
        if (typeof s !== "string" || s.length === 0) return false;
        const key = allowedDirectoryKey(s);
        // Pending wins over a conflicting list entry, however it got there.
        return key === null || !pendingKeys.has(key);
      });
    }
    return directories;
  });
  const pendingModeChange = parsePendingModeChange(perm.pendingModeChange);
  if (pendingModeChange === "malformed") {
    log.error("permissions.pendingModeChange in %s could not be interpreted — kept on disk, not applied", filePath);
  }
  return {
    permissions: {
      additionalDirectories: dirs,
      blockReadsOutsideWorkingDirectories: perm.blockReadsOutsideWorkingDirectories === true,
      pendingWorkspaceRootRemovals,
      reviewer: normalizeReviewerBlock(perm.reviewer),
      ...(pendingModeChange === undefined || pendingModeChange === "malformed" ? {} : { pendingModeChange }),
    },
    // An unreadable mode-change record denies permission admission, so it outranks the reviewer-only fault that admission tolerates.
    fault:
      pendingModeChange === "malformed"
        ? { kind: "pending-mode-change-malformed", filePath }
        : isReviewerModeInvalid(perm.reviewer)
        ? { kind: "reviewer-mode-invalid", filePath, detail: "Permission reviewer mode must be llm or disabled." }
        : journal.malformed.length > 0
        ? {
            kind: "pending-removals-malformed",
            filePath,
            entries: journal.malformed.length,
          }
        : null,
  };
}

// Separate actionable intents from malformed entries; preserve malformed bytes on every write and report faults on reads so one bad removal does not block all directory adds.
interface PendingWorkspaceRootRemovalJournal {
  intents: PendingWorkspaceRootRemoval[];
  // Entries kept verbatim, never interpreted and never dropped.
  malformed: unknown[];
}

function partitionPendingWorkspaceRootRemovals(
  parsed: unknown,
): PendingWorkspaceRootRemovalJournal {
  if (parsed === undefined) return { intents: [], malformed: [] };
  // A non-array value carries no entry to keep apart, so the value itself is the thing preserved — a later write returns it to the journal as one element of the array, after whatever intents that write decided on, rather than deleting a key it cannot read. It is the sole element only when the write leaves no intents behind.
  if (!Array.isArray(parsed)) return { intents: [], malformed: [parsed] };
  const seenOperations = new Set<string>();
  const intents: PendingWorkspaceRootRemoval[] = [];
  const malformed: unknown[] = [];
  for (const candidate of parsed) {
    if (!candidate || typeof candidate !== "object") {
      malformed.push(candidate);
      continue;
    }
    const value = candidate as Record<string, unknown>;
    if (
      typeof value.operationId !== "string"
      || !UUID_PATTERN.test(value.operationId)
      || typeof value.storedPath !== "string"
      || value.storedPath.length === 0
      || typeof value.runtimePath !== "string"
      || value.runtimePath.length === 0
      || typeof value.requestedAt !== "string"
      || value.requestedAt.length === 0
      || typeof value.source !== "string"
      || value.source.length === 0
      || seenOperations.has(value.operationId)
    ) {
      malformed.push(candidate);
      continue;
    }
    seenOperations.add(value.operationId);
    intents.push({
      operationId: value.operationId,
      storedPath: value.storedPath,
      runtimePath: value.runtimePath,
      requestedAt: value.requestedAt,
      source: value.source,
    });
  }
  return { intents, malformed };
}

// The journal a write persists: the intents it decided on, followed by the entries it could not read and therefore has no standing to remove.
function composePendingWorkspaceRootRemovals(
  intents: readonly PendingWorkspaceRootRemoval[],
  malformed: readonly unknown[],
): unknown[] {
  return [...intents, ...malformed];
}

function parsePendingModeChange(parsed: unknown): PendingPermissionModeChange | "malformed" | undefined {
  if (parsed === undefined) return undefined;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "malformed";
  const value = parsed as Record<string, unknown>;
  // A journal an older build left with the retired Allow writes mode finishes as Default (migrateStoredExecutionMode).
  const executionMode = migrateStoredExecutionMode(value.executionMode)?.mode;
  if (Object.keys(value).length !== 3 || typeof value.operationId !== "string" || !UUID_PATTERN.test(value.operationId)
    || executionMode === undefined || typeof value.reviewerMode !== "string" || !REVIEWER_MODES.has(value.reviewerMode as ReviewerMode)) {
    return "malformed";
  }
  return { operationId: value.operationId, executionMode, reviewerMode: value.reviewerMode as ReviewerMode };
}

function isReviewerModeInvalid(parsed: unknown): boolean {
  if (parsed === undefined) return false;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
  const mode = (parsed as Record<string, unknown>).mode;
  return mode !== undefined && (typeof mode !== "string" || !REVIEWER_MODES.has(mode as ReviewerMode));
}

// Disabled defaults under a fault carry no automatic-review authority; only an explicit supported mode repairs the setting.
function normalizeReviewerBlock(parsed: unknown): ReviewerSettingsBlock {
  if (isReviewerModeInvalid(parsed)) {
    const fallback = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).fallbackOnError : undefined;
    return { mode: "disabled", fallbackOnError: typeof fallback === "string" && REVIEWER_FALLBACKS.has(fallback as ReviewerFallbackOnError) ? fallback as ReviewerFallbackOnError : "deny" };
  }
  if (!parsed || typeof parsed !== "object") return structuredClone(DEFAULT_REVIEWER);
  const obj = parsed as Record<string, unknown>;
  const mode =
    typeof obj.mode === "string" && REVIEWER_MODES.has(obj.mode as ReviewerMode)
      ? (obj.mode as ReviewerMode)
      : DEFAULT_REVIEWER.mode;
  const fallbackOnError =
    typeof obj.fallbackOnError === "string" &&
    REVIEWER_FALLBACKS.has(obj.fallbackOnError as ReviewerFallbackOnError)
      ? (obj.fallbackOnError as ReviewerFallbackOnError)
      : DEFAULT_REVIEWER.fallbackOnError;
  // Only the known keys are carried, so the retired `provider`/`model`/`interactive`/`parentAdjudication` keys an older build wrote are dropped here and leave the file on the next save.
  return {
    mode,
    fallbackOnError,
  };
}

// Preserve untouched top-level/permission keys, write canonical directories and normalize reviewer settings on every mutation. The deprecated allowedDirectories alias is ignored by readers and preserved by writers; do not revive write-time cleanup.
function composeSettingsForPersist(
  existing: Record<string, unknown>,
  existingPerm: Record<string, unknown>,
  next: {
    additionalDirectories: readonly string[];
    // Omit to carry the existing block through the read-time normalizer.
    reviewer?: ReviewerSettingsBlock;
    // Already composed by `composePendingWorkspaceRootRemovals`, so it carries the malformed entries the reader kept on disk verbatim — hence `unknown`.
    pendingWorkspaceRootRemovals?: readonly unknown[];
  },
): Record<string, unknown> {
  return {
    ...existing,
    permissions: {
      ...existingPerm,
      additionalDirectories: [...next.additionalDirectories],
      ...(next.pendingWorkspaceRootRemovals === undefined
        ? {}
        : { pendingWorkspaceRootRemovals: [...next.pendingWorkspaceRootRemovals] }),
      reviewer: next.reviewer ?? (isReviewerModeInvalid(existingPerm.reviewer) ? existingPerm.reviewer : normalizeReviewerBlock(existingPerm.reviewer)),
    },
  };
}

// Atomically rewrite `~/.ave/config/settings.json` with a fresh `permissions.additionalDirectories` value. Preserves any other top-level keys present in the existing file. Permission policy also accepts a `reviewer` patch (partial). Provided keys overwrite; missing keys preserve existing values.
export async function writePermissionSettings(
  patch: {
    additionalDirectories?: string[];
    reviewer?: Partial<ReviewerSettingsBlock>;
  },
  pathOverride?: string,
): Promise<void> {
  const filePath = pathOverride ?? permissionSettingsPath();
  await withPermissionSettingsWrite(filePath, async (filePath) => {
    const existing = readSettingsObjectForUpdate(filePath);
    const existingPerm = (existing.permissions ?? {}) as Record<string, unknown>;
    if (isReviewerModeInvalid(existingPerm.reviewer) && patch.reviewer && patch.reviewer.mode === undefined) {
      throw new Error("Choose llm or disabled before changing permission reviewer settings.");
    }
    const existingReviewer = normalizeReviewerBlock(existingPerm.reviewer);
    const nextReviewer: ReviewerSettingsBlock | undefined = patch.reviewer
      ? validateReviewerPatch({ ...existingReviewer, ...patch.reviewer })
      : undefined;
    const nextDirs =
      patch.additionalDirectories !== undefined
        ? [...patch.additionalDirectories]
        : Array.isArray(existingPerm.additionalDirectories)
          ? (existingPerm.additionalDirectories as string[])
          : [];
    const merged = composeSettingsForPersist(existing, existingPerm, {
      additionalDirectories: nextDirs,
      reviewer: nextReviewer,
    });
    writeOwnerConfigurationFile(filePath, JSON.stringify(merged, null, 2), 0o600);
  });
}

// Strict validate a candidate reviewer block. Used by the slash handler / IPC writes — invalid input rejected with an error message (no silent default-substitution at write time, only at read time for hand-edited files).
const REVIEWER_BLOCK_KEYS: ReadonlySet<string> = new Set([
  "mode",
  "fallbackOnError",
] satisfies ReadonlyArray<keyof ReviewerSettingsBlock>);

function validateReviewerPatch(patch: ReviewerSettingsBlock): ReviewerSettingsBlock {
  if (!REVIEWER_MODES.has(patch.mode)) {
    throw new Error(
      `permissions.reviewer.mode invalid: '${patch.mode}'. Allowed: ${[...REVIEWER_MODES].join("|")}`,
    );
  }
  const unknownKeys = Object.keys(patch).filter((key) => !REVIEWER_BLOCK_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `permissions.reviewer has unsupported keys: ${unknownKeys.join(", ")}. ` +
      `The reviewer model is set with permissions.judge.model.`,
    );
  }
  if (!REVIEWER_FALLBACKS.has(patch.fallbackOnError)) {
    throw new Error(
      `permissions.reviewer.fallbackOnError invalid: '${patch.fallbackOnError}'. Allowed: ${[...REVIEWER_FALLBACKS].join("|")}`,
    );
  }
  return patch;
}

/** Record a durable mode change: the new reviewer mode and the intent in one atomic write. A previous intent, readable or not, is superseded. */
export async function beginPermissionModeChangePersist(
  change: { executionMode: ExecutionMode; reviewerMode: ReviewerMode },
  pathOverride?: string,
): Promise<string> {
  const operationId = randomUUID();
  await withPermissionSettingsWrite(pathOverride ?? permissionSettingsPath(), async (filePath) => {
    const existing = readSettingsObjectForUpdate(filePath);
    const existingPerm = (existing.permissions ?? {}) as Record<string, unknown>;
    const reviewer = validateReviewerPatch({ ...normalizeReviewerBlock(existingPerm.reviewer), mode: change.reviewerMode });
    const pendingModeChange: PendingPermissionModeChange = { operationId, executionMode: change.executionMode, reviewerMode: change.reviewerMode };
    const merged = composeSettingsForPersist(existing, { ...existingPerm, pendingModeChange }, {
      additionalDirectories: Array.isArray(existingPerm.additionalDirectories) ? (existingPerm.additionalDirectories as string[]) : [],
      reviewer,
    });
    writeOwnerConfigurationFile(filePath, JSON.stringify(merged, null, 2), 0o600);
  });
  return operationId;
}

/**
 * Clear a mode change's intent once both stores hold its pair, or, with `restoreReviewerMode`, abandon it before the mode file
 * changed and put the previous reviewer mode back in the same write.
 */
export async function finishPermissionModeChangePersist(
  operationId: string,
  pathOverride?: string,
  restoreReviewerMode?: ReviewerMode,
): Promise<void> {
  await withPermissionSettingsWrite(pathOverride ?? permissionSettingsPath(), async (filePath) => {
    const existing = readSettingsObjectForUpdate(filePath);
    const { pendingModeChange, ...existingPerm } = (existing.permissions ?? {}) as Record<string, unknown>;
    const pending = parsePendingModeChange(pendingModeChange);
    if (pending === undefined || pending === "malformed" || pending.operationId !== operationId) {
      throw new Error(`Permission mode change ${operationId} is no longer the recorded change; repair or restore the settings file.`);
    }
    const merged = composeSettingsForPersist(existing, existingPerm, {
      additionalDirectories: Array.isArray(existingPerm.additionalDirectories) ? (existingPerm.additionalDirectories as string[]) : [],
      ...(restoreReviewerMode === undefined ? {} : {
        reviewer: validateReviewerPatch({ ...normalizeReviewerBlock(existingPerm.reviewer), mode: restoreReviewerMode }),
      }),
    });
    writeOwnerConfigurationFile(filePath, JSON.stringify(merged, null, 2), 0o600);
  });
}

// Permission policy persist a reviewer-block partial. Convenience helper for `/permission reviewer...` slash dispatchers.
export async function setReviewerSettingsPersist(
  patch: Partial<ReviewerSettingsBlock>,
  pathOverride?: string,
): Promise<ReviewerSettingsBlock> {
  await writePermissionSettings({ reviewer: patch }, pathOverride);
  return readPermissionSettings(pathOverride).permissions.reviewer;
}

export type JudgeSettingsReadResult = Pick<NormalizedJudgeSettings, "settings" | "issues" | "chainRejected" | "modelRejected" | "rejectedModel"> & {
  // An existing settings document could not be safely interpreted.
  unreadable?: true;
};

// Read the user-owned judge block without concealing malformed file content.
export function readJudgeSettings(
  pathOverride?: string,
  catalog?: JudgeModelCatalog,
): JudgeSettingsReadResult {
  const filePath = pathOverride ?? permissionSettingsPath();
  try {
    const document = readSettingsDocument(filePath, false);
    const permissions = document.permissions;
    if (permissions !== undefined &&
        (!permissions || typeof permissions !== "object" || Array.isArray(permissions))) {
      return { ...normalizeJudgeSettings(undefined, catalog), issues: ["permissions must be an object"], unreadable: true };
    }
    return normalizeJudgeSettings((permissions as Record<string, unknown> | undefined)?.judge, catalog);
  } catch (error) {
    if (error instanceof AveHomeConfigurationUntrustedError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return normalizeJudgeSettings(undefined, catalog);
    log.warn("Judge settings could not be read: %s", (error as Error).message);
    return { ...normalizeJudgeSettings(undefined, catalog), issues: ["Judge settings file could not be read"], unreadable: true };
  }
}

export type StoredJudgeModelRef = SystemSubagentModelRef;

function storedJudgeModelRef(raw: unknown): StoredJudgeModelRef | null {
  if (isSystemSubagentModelRef(raw)) return raw;
  if (typeof raw !== "string") return null;
  const slash = raw.indexOf("/");
  const vendor = raw.slice(0, slash);
  return slash > 0 && isLLMVendor(vendor) ? { vendor, model: raw.slice(slash + 1) } : null;
}

// The models the stored judge settings name, as written and read without the model catalog: the reviewer model (`permissions.judge.model`) and each chain stage's own `model`, in chain order. A change to such a model's route or catalogue must re-wire even when the model is not (or no longer) offered. An entry is `null` when unset, absent or not a known provider; read failures must surface to the caller.
export function readJudgeStoredModels(pathOverride?: string): {
  reviewer: StoredJudgeModelRef | null;
  stages: Array<StoredJudgeModelRef | null>;
} {
  try {
    const judge = (readSettingsDocument(pathOverride ?? permissionSettingsPath()).permissions as Record<string, unknown> | undefined)?.judge;
    const block = judge && typeof judge === "object" ? judge as Record<string, unknown> : {};
    const chain = Array.isArray(block.chain) ? block.chain : [];
    return {
      reviewer: storedJudgeModelRef(block.model),
      stages: chain.map((stage) =>
        stage && typeof stage === "object" ? storedJudgeModelRef((stage as Record<string, unknown>).model) : null),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { reviewer: null, stages: [] };
    throw error;
  }
}

export interface JudgeSettingsWriteReceipt {
  settings: JudgeSettings;
  // Restore the exact prior subtree, including rejected configuration or absence.
  rollback(): Promise<void>;
}

function judgePermissionsForUpdate(document: Record<string, unknown>): Record<string, unknown> {
  if (document.permissions !== undefined &&
      (!document.permissions || typeof document.permissions !== "object" || Array.isArray(document.permissions))) {
    throw new JudgeSettingsError("permissions must be an object");
  }
  return (document.permissions ?? {}) as Record<string, unknown>;
}

function parsePluginDirectoryReadGrants(raw: unknown): readonly PluginDirectoryReadGrant[] {
  if (raw === undefined) return [];
  const refuse = () => new PluginDirectoryReadGrantError("plugin-read-root-unverified");
  if (!Array.isArray(raw)) throw refuse();
  const ids = new Set<string>();
  return raw.map((entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw refuse();
    const {
      grantId, pluginId, installSourceIdentity, approvedScopeHash, workerId,
      canonicalPath, volumeIdentity, directoryIdentity, ancestorIdentities, approvedAt, revocationPending, supervisors, holderBootIdentifier,
    } = entry as Partial<PluginDirectoryReadGrant>;
    if (typeof grantId !== "string" || !UUID_PATTERN.test(grantId) || ids.has(grantId)
      || typeof pluginId !== "string" || !/^[a-z][a-z0-9-]*$/u.test(pluginId)
      || typeof workerId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(workerId)
      || typeof approvedScopeHash !== "string" || !/^[a-f0-9]{64}$/u.test(approvedScopeHash)
      || typeof installSourceIdentity !== "string" || !installSourceIdentity
      || typeof canonicalPath !== "string" || !/^[a-z]:\\.+/iu.test(canonicalPath)
      || typeof volumeIdentity !== "string" || !volumeIdentity
      || typeof directoryIdentity !== "string" || !/^[a-f0-9]{48}$/u.test(directoryIdentity)
      || !Array.isArray(ancestorIdentities) || ancestorIdentities.length === 0
      || !ancestorIdentities.every((id: unknown) => typeof id === "string" && /^[a-f0-9]{48}$/u.test(id))
      || typeof approvedAt !== "string" || !Number.isFinite(Date.parse(approvedAt))
      || (revocationPending !== undefined && revocationPending !== true)
      || (holderBootIdentifier !== undefined && (typeof holderBootIdentifier !== "string"
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(holderBootIdentifier)
        || holderBootIdentifier === "00000000-0000-0000-0000-000000000000"))) throw refuse();
    if (supervisors !== undefined && (!Array.isArray(supervisors) || supervisors.some(owner => !owner
      || !Number.isInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0xffffffff
      || typeof owner.creationTime !== "string" || !/^[1-9][0-9]{0,19}$/u.test(owner.creationTime)))) throw refuse();
    ids.add(grantId);
    return Object.freeze({
      grantId, pluginId, installSourceIdentity, approvedScopeHash, workerId,
      canonicalPath, volumeIdentity, directoryIdentity, ancestorIdentities: Object.freeze([...ancestorIdentities]),
      approvedAt, ...(revocationPending === true ? { revocationPending } : {}),
      ...(holderBootIdentifier === undefined ? {} : { holderBootIdentifier }),
      ...(supervisors === undefined ? {} : {
        supervisors: Object.freeze(supervisors.map(({ pid, creationTime }) => Object.freeze({ pid, creationTime }))),
      }),
    });
  });
}

export function readPluginDirectoryReadGrants(pathOverride?: string): readonly PluginDirectoryReadGrant[] {
  const filePath = pathOverride ?? permissionSettingsPath();
  try {
    const document = readSettingsDocument(filePath);
    const permissions = (document.permissions ?? {}) as Record<string, unknown>;
    return Object.freeze(parsePluginDirectoryReadGrants(permissions.pluginDirectoryReadGrants));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.freeze([]);
    throw new PluginDirectoryReadGrantError("plugin-read-root-unverified", { cause: error });
  }
}

const pluginDirectoryReadGrantListeners = new Set<() => void>();

export function onPluginDirectoryReadGrantsChanged(listener: () => void): () => void {
  pluginDirectoryReadGrantListeners.add(listener);
  return () => { pluginDirectoryReadGrantListeners.delete(listener); };
}

async function mutatePluginDirectoryReadGrants(
  mutation: (grants: readonly PluginDirectoryReadGrant[]) =>
    readonly PluginDirectoryReadGrant[] | Promise<readonly PluginDirectoryReadGrant[]>,
  pathOverride?: string,
  authority?: ApprovalPersistenceGuard,
  notify = true,
): Promise<void> {
  const filePath = pathOverride ?? permissionSettingsPath();
  await withPermissionSettingsWrite(filePath, async (boundPath) => {
    if (authority) await refreshApprovalPersistence(authority);
    const document = readSettingsObjectForUpdate(boundPath);
    const permissions = (document.permissions ?? {}) as Record<string, unknown>;
    const current = parsePluginDirectoryReadGrants(permissions.pluginDirectoryReadGrants);
    const next = await mutation(current);
    if (next === current) return;
    const body = JSON.stringify({
      ...document,
      permissions: { ...permissions, pluginDirectoryReadGrants: parsePluginDirectoryReadGrants(next) },
    }, null, 2);
    assertWorkspaceAuthorityWritable(boundPath);
    try {
      if (authority) {
        if (!replaceOwnerConfigurationFileIf(boundPath, body, authority.isCurrent, 0o600)) {
          throw new ApprovalPersistenceError();
        }
      } else {
        writeOwnerConfigurationFile(boundPath, body, 0o600);
      }
    } finally {
      if (notify) for (const listener of pluginDirectoryReadGrantListeners) listener();
    }
  });
}

export async function approvePluginDirectoryReadGrant(
  principal: PluginDirectoryReadGrantPrincipal,
  directory: PluginDirectoryReadGrantDirectory,
  authority: ApprovalPersistenceGuard,
  pathOverride?: string,
): Promise<PluginDirectoryReadGrant> {
  const grant: PluginDirectoryReadGrant = {
    ...principal, ...directory, grantId: randomUUID(), approvedAt: new Date().toISOString(), supervisors: [],
  };
  let saved = grant;
  await mutatePluginDirectoryReadGrants((current) => {
    const matchingRoot = (record: PluginDirectoryReadGrant) => record.pluginId === grant.pluginId
      && record.canonicalPath.toLowerCase() === grant.canonicalPath.toLowerCase();
    if (current.some(record => matchingRoot(record) && record.revocationPending)) {
      throw new PluginDirectoryReadGrantError("plugin-read-root-revocation-pending");
    }
    if (current.some(record => record.pluginId === grant.pluginId && !matchingRoot(record)
      && (isWindowsPathAtOrUnder(grant.canonicalPath, record.canonicalPath)
        || isWindowsPathAtOrUnder(record.canonicalPath, grant.canonicalPath)))) {
      throw new PluginDirectoryReadGrantError("plugin-read-root-protected");
    }
    const previous = current.find(matchingRoot);
    // A reapproval can replace the grant while the old holder is still retiring.
    if (previous) {
      const { supervisors: _, ...approval } = grant;
      saved = {
        ...approval,
        ...(previous.supervisors === undefined ? {} : { supervisors: previous.supervisors }),
        ...(previous.holderBootIdentifier === undefined ? {} : { holderBootIdentifier: previous.holderBootIdentifier }),
      };
    }
    return [...current.filter(record => !matchingRoot(record)), saved];
  }, pathOverride, authority);
  return saved;
}

/** Record the supervisor before authorizing native creation. The same write lock serializes revocation. */
export async function recordPluginDirectoryReadSupervisor(
  grantIds: readonly string[],
  supervisor: DirectoryReadSupervisorIdentity,
  pathOverride?: string,
): Promise<void> {
  await mutatePluginDirectoryReadGrants(current => {
    for (const id of grantIds) {
      const grant = current.find(record => record.grantId === id);
      if (grant?.revocationPending) throw new PluginDirectoryReadGrantError("plugin-read-root-revocation-pending");
      if (grant?.supervisors === undefined) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
    }
    const holderBootIdentifier = windowsDirectoryReadBootIdentifier();
    return current.map(record => grantIds.includes(record.grantId) ? {
      ...record,
      supervisors: [...(record.supervisors ?? []), supervisor],
      holderBootIdentifier,
    } : record);
  }, pathOverride, undefined, false);
}

/** Forget a launch only after its authenticated teardown has verified the holder tree. */
export async function recordPluginDirectoryReadSupervisorRelease(
  supervisor: DirectoryReadSupervisorIdentity,
  pathOverride?: string,
): Promise<void> {
  await mutatePluginDirectoryReadGrants(current => {
    const matches = (owner: DirectoryReadSupervisorIdentity) =>
      owner.pid === supervisor.pid && owner.creationTime === supervisor.creationTime;
    if (!current.some(record => record.supervisors?.some(matches))) return current;
    return current.map(record => record.supervisors?.some(matches)
      ? { ...record, supervisors: record.supervisors.filter(owner => !matches(owner)) }
      : record);
  }, pathOverride, undefined, false);
}

/** Keep the withdrawal journal until the lifecycle owner has verified release. */
export async function beginPluginDirectoryReadRevocation(grantId: string, pathOverride?: string): Promise<void> {
  await mutatePluginDirectoryReadGrants((current) => {
    const grant = current.find(record => record.grantId === grantId);
    if (!grant) throw new PluginDirectoryReadGrantError("plugin-read-root-unapproved");
    if (grant.revocationPending) return current;
    return current.map(record => record === grant ? { ...record, revocationPending: true } : record);
  }, pathOverride);
}

export async function finishPluginDirectoryReadRevocations(grantIds: readonly string[], pathOverride?: string): Promise<void> {
  const requested = new Set(grantIds);
  let fenced = false;
  await mutatePluginDirectoryReadGrants(current => {
    const bootIdentifier = windowsDirectoryReadBootIdentifier();
    let changed = false;
    const next = current.flatMap(grant => {
      if (!grant.revocationPending || !requested.has(grant.grantId)) return [grant];
      if (grant.supervisors?.length === 0
        || (bootIdentifier !== undefined && grant.holderBootIdentifier !== undefined
          && grant.holderBootIdentifier !== bootIdentifier)) {
        changed = true;
        return [];
      }
      fenced = true;
      if (grant.holderBootIdentifier === undefined && bootIdentifier !== undefined) {
        changed = true;
        return [{ ...grant, holderBootIdentifier: bootIdentifier }];
      }
      return [grant];
    });
    return changed ? next : current;
  }, pathOverride);
  // Persist all boot observations before reporting that any holder is unresolved.
  if (fenced) throw new PluginDirectoryReadGrantError("plugin-read-root-revocation-pending");
}

function persistJudgeSubtree(
  filePath: string,
  document: Record<string, unknown>,
  permissions: Record<string, unknown>,
  subtree: { present: boolean; value?: unknown },
  keepPermissionsContainer: boolean,
): void {
  const nextPermissions = { ...permissions };
  if (subtree.present) nextPermissions.judge = subtree.value;
  else delete nextPermissions.judge;
  const nextDocument = { ...document };
  if (keepPermissionsContainer || Object.keys(nextPermissions).length > 0) nextDocument.permissions = nextPermissions;
  else delete nextDocument.permissions;
  writeOwnerConfigurationFile(filePath, JSON.stringify(nextDocument, null, 2), 0o600);
}

// Atomically merge a user patch and retain its exact host-owned rollback state.
export async function setJudgeSettingsPersist(
  patch: unknown,
  pathOverride?: string,
  catalog?: JudgeModelCatalog,
): Promise<JudgeSettingsWriteReceipt> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new JudgeSettingsError("permissions.judge patch must be an object");
  }
  const update = patch as Record<string, unknown>;
  const allowed = new Set(["model", "chain", "provider", "external", "mode", "categories", "timeoutMs", "chainDeadlineMs", "breaker"]);
  if (Object.keys(update).some((key) => !allowed.has(key))) {
    throw new JudgeSettingsError("permissions.judge patch contains unknown fields");
  }
  const filePath = pathOverride ?? permissionSettingsPath();
  let receipt: JudgeSettingsWriteReceipt | undefined;
  await withPermissionSettingsWrite(filePath, async (filePath) => {
    const document = readSettingsObjectForUpdate(filePath);
    const permissions = judgePermissionsForUpdate(document);
    const previous = { present: Object.hasOwn(permissions, "judge"), value: permissions.judge };
    const permissionsPresent = Object.hasOwn(document, "permissions");
    const stored = (permissions.judge && typeof permissions.judge === "object" && !Array.isArray(permissions.judge)
      ? permissions.judge : {}) as Record<string, unknown>;
    const normalized = normalizeJudgeSettings(permissions.judge, catalog);
    const current = serializeJudgeSettings(normalized.settings);
    if (update.provider !== undefined || update.external !== undefined) delete current.chain;
    const merged = { ...current, ...update };
    for (const key of ["categories", "breaker"] as const) {
      if (update[key] && typeof update[key] === "object" && !Array.isArray(update[key])) {
        merged[key] = { ...(current[key] as Record<string, unknown>), ...(update[key] as Record<string, unknown>) };
      }
    }
    // Only the patched fields are validated against their normalized neighbours. A stored value the host rejected (an unavailable reviewer model, a chain it could not accept) and that this patch does not replace is written back exactly as stored, so saving another field never turns it into "follow chat" or "off": it keeps failing closed until replaced.
    const keepModel = normalized.modelRejected === true && !Object.hasOwn(update, "model");
    const keepChain = normalized.chainRejected === true &&
      !["chain", "provider", "external"].some((key) => Object.hasOwn(update, key));
    const settings = validateJudgeSettings(merged, catalog);
    const applied = serializeJudgeSettings(settings);
    if (keepModel) applied.model = stored.model;
    if (keepChain) {
      delete applied.chain;
      for (const key of ["chain", "provider", "external"] as const) {
        if (Object.hasOwn(stored, key)) applied[key] = stored[key];
      }
    }
    const appliedIdentity = JSON.stringify(applied);
    persistJudgeSubtree(filePath, document, permissions, { present: true, value: applied }, true);
    receipt = {
      settings,
      async rollback() {
        await withPermissionSettingsWrite(filePath, async (filePath) => {
          const latest = readSettingsObjectForUpdate(filePath);
          const latestPermissions = judgePermissionsForUpdate(latest);
          if (!Object.hasOwn(latestPermissions, "judge") || JSON.stringify(latestPermissions.judge) !== appliedIdentity) {
            throw new Error("Judge settings changed before rollback");
          }
          persistJudgeSubtree(filePath, latest, latestPermissions, previous, permissionsPresent);
        });
      },
    };
  });
  if (!receipt) throw new Error("Judge settings were not persisted");
  return receipt;
}

// Resolve an existing directory to the identity that is persisted in the permission SOT. Keeping the real path (instead of a symlink alias) freezes the authorized target even if that alias is later removed or retargeted. Legacy/non-existent values are kept verbatim so hand-edited settings and the slash-command parser retain their existing behaviour; workspace IPC validates existence before calling this helper.
function persistedAllowedDirectory(dir: string): string {
  if (dir.trim().length === 0) return dir;
  const resolved = pathResolve(dir);
  return existsSync(resolved) ? canonicalizePathForMatch(resolved) : dir;
}

function allowedDirectoryKey(dir: string): string | null {
  if (dir.trim().length === 0) return null;
  try {
    return caseFoldForMatch(canonicalizePathForMatch(pathResolve(dir)));
  } catch {
    return null;
  }
}

async function mutateAllowedDirectoriesPersist(
  mutation: (
    current: string[],
    pending: readonly PendingWorkspaceRootRemoval[],
  ) => string[],
  pathOverride?: string,
  authority?: ApprovalPersistenceGuard,
): Promise<string[]> {
  const filePath = pathOverride ?? permissionSettingsPath();
  let result: string[] = [];
  await withPermissionSettingsWrite(filePath, async (filePath) => {
    // A directory approval can wait for the settings queue while holding the workspace lifecycle lock.
    if (authority) await refreshApprovalPersistence(authority);
    const existing = readSettingsObjectForUpdate(filePath);
    const existingPerm = { ...((existing.permissions ?? {}) as Record<string, unknown>) };
    const current = Array.isArray(existingPerm.additionalDirectories)
      ? existingPerm.additionalDirectories.filter(
          (value): value is string => typeof value === "string",
        )
      : [];
    const journal = partitionPendingWorkspaceRootRemovals(
      existingPerm.pendingWorkspaceRootRemovals,
    );
    const next = withLocalityDecision(() => mutation(current, journal.intents));
    result = [...next];
    if (
      next.length === current.length &&
      next.every((value, index) => value === current[index])
    ) {
      return;
    }
    const merged = composeSettingsForPersist(existing, existingPerm, {
      additionalDirectories: next,
    });
    const body = JSON.stringify(merged, null, 2);
    assertWorkspaceAuthorityWritable(filePath);
    if (authority) {
      if (!replaceOwnerConfigurationFileIf(filePath, body, authority.isCurrent, 0o600)) {
        throw new ApprovalPersistenceError();
      }
    } else {
      writeOwnerConfigurationFile(filePath, body, 0o600);
    }
  });
  return result;
}

// Append a directory to `permissions.additionalDirectories`. Persists via writePermissionSettings. De-duplicates by exact string. Returns the post-add list (caller may show in toast).
export async function addAllowedDirectoryPersist(
  dir: string,
  pathOverride?: string,
  authority?: ApprovalPersistenceGuard,
): Promise<string[]> {
  const stored = persistedAllowedDirectory(dir);
  return mutateAllowedDirectoriesPersist((list, pending) => {
    const targetKey = allowedDirectoryKey(stored);
    if (
      targetKey !== null
      && pending.some((intent) => allowedDirectoryKey(intent.runtimePath) === targetKey)
    ) {
      throw Object.assign(new Error("workspace-root-removal-pending"), {
        code: "WORKSPACE_ROOT_REMOVAL_PENDING",
      });
    }
    if (
      list.some((entry) =>
        targetKey === null ? entry === stored : allowedDirectoryKey(entry) === targetKey,
      )
    ) {
      return list;
    }
    return [...list, stored];
  }, pathOverride, authority);
}

// Remove a directory from `permissions.additionalDirectories`. Returns the post-removal list. No-op when the dir is not present.
export async function removeAllowedDirectoryPersist(
  dir: string,
  pathOverride?: string,
): Promise<string[]> {
  return mutateAllowedDirectoriesPersist((list) => {
    const targetKey = allowedDirectoryKey(dir);
    return list.filter((entry) =>
      targetKey === null ? entry !== dir : allowedDirectoryKey(entry) !== targetKey,
    );
  }, pathOverride);
}

export interface BeginWorkspaceRootRemovalResult {
  intent: PendingWorkspaceRootRemoval;
  activeDirectories: string[];
  created: boolean;
}

// Atomically cut a registered root out of the active allow-list and append a durable cleanup intent. A matching pending operation is returned on retry.
export async function beginWorkspaceRootRemovalPersist(
  root: string,
  source: string,
  pathOverride?: string,
): Promise<BeginWorkspaceRootRemovalResult | null> {
  const filePath = pathOverride ?? permissionSettingsPath();
  let result: BeginWorkspaceRootRemovalResult | null = null;
  await withPermissionSettingsWrite(filePath, async (filePath) => withLocalityDecision(() => {
    const existing = readSettingsObjectForUpdate(filePath);
    const existingPerm = { ...((existing.permissions ?? {}) as Record<string, unknown>) };
    const current = Array.isArray(existingPerm.additionalDirectories)
      ? existingPerm.additionalDirectories.filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        )
      : [];
    const journal = partitionPendingWorkspaceRootRemovals(
      existingPerm.pendingWorkspaceRootRemovals,
    );
    const pending = journal.intents;
    const targetKey = allowedDirectoryKey(root);
    const existingIntent = pending.find((intent) =>
      targetKey === null
        ? intent.runtimePath === root || intent.storedPath === root
        : allowedDirectoryKey(intent.runtimePath) === targetKey,
    );
    const storedPath = current.find((candidate) =>
      targetKey === null ? candidate === root : allowedDirectoryKey(candidate) === targetKey,
    );
    if (!storedPath) {
      if (existingIntent) {
        result = { intent: existingIntent, activeDirectories: [...current], created: false };
      }
      return;
    }

    const runtimePath = canonicalizePathForMatch(pathResolve(storedPath));
    const runtimeKey = allowedDirectoryKey(runtimePath);
    const intent = existingIntent ?? {
      operationId: randomUUID(),
      storedPath,
      runtimePath,
      requestedAt: new Date().toISOString(),
      source,
    };
    const activeDirectories = current.filter((candidate) =>
      runtimeKey === null
        ? candidate !== storedPath
        : allowedDirectoryKey(candidate) !== runtimeKey,
    );
    const nextPending = existingIntent ? pending : [...pending, intent];
    const merged = composeSettingsForPersist(existing, existingPerm, {
      additionalDirectories: activeDirectories,
      pendingWorkspaceRootRemovals: composePendingWorkspaceRootRemovals(
        nextPending,
        journal.malformed,
      ),
    });
    assertWorkspaceAuthorityWritable(filePath);
    try {
      writeOwnerConfigurationFile(filePath, JSON.stringify(merged, null, 2), 0o600);
    } catch (error: unknown) {
      if (!isCommittedAtomicWriteError(error)) throw error;
      const verified = readPermissionSettings(filePath).permissions;
      const intentCommitted = verified.pendingWorkspaceRootRemovals.some(
        (candidate) => candidate.operationId === intent.operationId,
      );
      const rootInactive = !verified.additionalDirectories.some(
        (candidate) => runtimeKey !== null && allowedDirectoryKey(candidate) === runtimeKey,
      );
      if (!intentCommitted || !rootInactive) throw error;
    }
    result = { intent, activeDirectories, created: !existingIntent };
  }));
  return result;
}

// Complete one exact operation; stale operation IDs are ABA-safe no-ops.
export async function completeWorkspaceRootRemovalPersist(
  operationId: string,
  pathOverride?: string,
): Promise<boolean> {
  const filePath = pathOverride ?? permissionSettingsPath();
  let completed = false;
  await withPermissionSettingsWrite(filePath, async (filePath) => withLocalityDecision(() => {
    const existing = readSettingsObjectForUpdate(filePath);
    const existingPerm = { ...((existing.permissions ?? {}) as Record<string, unknown>) };
    const journal = partitionPendingWorkspaceRootRemovals(
      existingPerm.pendingWorkspaceRootRemovals,
    );
    const pending = journal.intents;
    const intent = pending.find((candidate) => candidate.operationId === operationId);
    if (!intent) return;
    const intentKey = allowedDirectoryKey(intent.runtimePath);
    const current = Array.isArray(existingPerm.additionalDirectories)
      ? existingPerm.additionalDirectories.filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        )
      : [];
    const activeDirectories = current.filter((candidate) =>
      intentKey === null
        ? candidate !== intent.storedPath
        : allowedDirectoryKey(candidate) !== intentKey,
    );
    const merged = {
      ...existing,
      permissions: {
        ...existingPerm,
        additionalDirectories: activeDirectories,
        pendingWorkspaceRootRemovals: composePendingWorkspaceRootRemovals(
          pending.filter((candidate) => candidate.operationId !== operationId),
          journal.malformed,
        ),
        reviewer: isReviewerModeInvalid(existingPerm.reviewer) ? existingPerm.reviewer : normalizeReviewerBlock(existingPerm.reviewer),
      },
    };
    assertWorkspaceAuthorityWritable(filePath);
    try {
      writeOwnerConfigurationFile(filePath, JSON.stringify(merged, null, 2), 0o600);
    } catch (error: unknown) {
      if (!isCommittedAtomicWriteError(error)) throw error;
      const verified = readPermissionSettings(filePath).permissions;
      const intentGone = !verified.pendingWorkspaceRootRemovals.some(
        (candidate) => candidate.operationId === operationId,
      );
      const rootInactive = !verified.additionalDirectories.some(
        (candidate) => intentKey !== null && allowedDirectoryKey(candidate) === intentKey,
      );
      if (!intentGone || !rootInactive) throw error;
    }
    completed = true;
  }));
  return completed;
}
