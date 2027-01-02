import { ensureSessionDirectory } from "./session-directory.js";
import { preserveRecoveryCopy, type RecoveryCopyWriter } from "../lib/recovery-copy.js";
import { isValidStoredRun } from "../routines/run-shape.js";
import { mergeScheduleRunRecords, scheduleRunKey, type RoutineRun, type ScheduleRunRecord } from "../shared/routines-types.js";
import { hash } from "node:crypto";
import { type BigIntStats, type Stats, stat as statFile, watch, closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync, utimesSync, writeFileSync, unlinkSync, rmSync } from "node:fs";
import { open, readFile, readdir, rm, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { resolveConversationTitle, transcriptConversationTitle, unwrapStagedText } from "../shared/conversation-title.js";
import { stripStagedEnvelopeTags } from "../shared/staged-origins.js";
import { readBoundedTextWindow } from "../shared/bounded-tool-output.js";
import { ToolOutputArtifactStore } from "./tool-output-artifact-store.js";
import { deleteCodeCheckpoints } from "./code-checkpoints.js";
import { deleteHeldResults, forgetHeldResults } from "./held-results.js";
import { MAX_TOOL_RESULT_ARTIFACT_BYTES, MAX_TOOL_OUTPUT_PREVIEW_CHARS, normalizeToolOutputArtifactInfo, type ToolOutputCapture, type ToolOutputArtifactInfo } from "../shared/tool-output-artifact.js";
import { isValidSessionId, SESSION_ID_NAMESPACE_KINDS } from "../shared/session-id.js";
import type { BackgroundShellHandle, BackgroundShellRecovery } from "../shared/shell-tasks.js";
import { withFileLock, withInProcessFileQueue } from "../lib/with-file-lock.js";
import { retryOnFileLock, SYNC_UI_BLOCKING_ATTEMPTS } from "../lib/transient-fs-lock-retry.js";
import { errorMessage } from "../shared/error-message.js";
import { isCommittedAtomicWriteError, syncExistingFile, writeUtf8FileAtomic, replaceUtf8FileAtomicIf, isMissingPathError, syncExistingFileSync, syncDirectorySync } from "../lib/atomic-file.js";
import { isSessionTaskItem, type SessionTaskItem } from "../shared/session-tasks.js";
import { isSessionGoal, type SessionGoal } from "../shared/session-goal.js";
import { type ChatRouteRef, isChatRouteRef } from "../shared/chat-route.js";
import { normalizeModelPick, type ModelPick } from "../shared/orchestrator.js";
import { createLogger } from "../lib/logger.js";
import { aveHome } from "../shared/ave-home.js";
import { sessionStorePath, SUBAGENT_SESSION_NAMESPACE } from "../shared/session-store-path.js";
import { getLocale, isLocaleMessagesLoaded, t } from "../i18n/index.js";
import { projectRootEquals, projectRootKey } from "../shared/project-identity.js";
import { parseWorkBoardOriginSessionId } from "../shared/work-board-types.js";
import type { CheckpointTrigger } from "./memory-manager.js";
import type { SessionFamily, SessionKind, SessionListRow } from "../shared/session-lookup.js";
import { maskSensitiveData } from "../shared/dlp.js";
import {
  A2ATaskState,
  A2A_HANDLER_ID_PATTERN,
  A2A_PROJECTED_TASK_STATE_VALUES,
  isA2ATerminalTaskState,
  type A2AProjectedTaskState,
} from "../shared/a2a.js";
import { storedSubAgentModel, type SubAgentModel, type SubAgentSuspensionReason } from "../shared/subagent-events.js";
import {
  buildToolResultStrippedStub,
  buildToolResultTruncatedStub,
  type ToolResultArtifactUnavailableInfo,
  isToolResultStrippedStub,
  isToolResultStubContent,
  type ToolResultTruncatedInfo,
} from "../shared/tool-result-stub.js";
import { countLines } from "../shared/tool-result-trim.js";
import { budgetTokens } from "../shared/token-estimate.js";
import { SessionSearchIndex, type IndexedSessionInput, type SessionSearchIndexHit } from "./session-search-index.js";
import { hasExcessiveSearchRows, missingSessionIds, readSearchSource, SearchReconciliationInterrupted } from "./session-search-reconcile.js";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { ArchivedSearchSources, searchLargeHistory } from "./large-session-search.js";
import type { SessionSearchUnanswered } from "../shared/session-search.js";
import { InvalidSessionFilenameError, isSessionIoError } from "./session-read-error.js";
import { isRecord } from "../shared/is-record.js";
import { parseStrictJsonText } from "../shared/strict-json.js";
import { dlpSafeCandidate, isSafeStructuralId } from "../shared/dlp-safe-id.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { parseJsonlLines } from "../lib/jsonl-record-file.js";
import { scanMatchingJsonlLines, scanMatchingLinesForDisplay } from "./session-jsonl.js";
import { MIN_LIST_ROWS_BYTES, previewText, readListRows } from "./session-list-rows.js";
import { isScheduleRunRecord, storedSchedule } from "./session-scan.js";
import { type ArchivedHistory, historyCursor, isLargeSessionFile, LARGE_SESSION_BYTES, readSessionHistoryPage } from "./session-history-page.js";
import { inspectLargeTranscript, readLargeUsage, regularTranscript } from "./large-session-resume.js";
import { archiveAndPublish, recoverArchiveTransfer, type CheckpointRetirement } from "./session-archive-transfer.js";
import { parseArchivedHistory, pendingArchiveLink } from "./session-archive-recovery.js";
import {
  appendJsonlRecords, type AppendOptions, type AppendedTranscriptState,
  orderToolResultRows,
  parseTurnInflightRecord,
  recoverInterruptedTurn,
  removeTurnInflightRecord,
  rowIdsOf,
  sessionProgressRows,
  turnInflightPath,
  writeTurnInflightRecord,
  type TurnInflightPartial,
} from "./session-turn-journal.js";

import { isSuggestionsSession } from "../shared/suggestions-session.js";
import { openFeatureNamespace, preparePrivateFileDirectory, preserveDamagedFile, reportTranscriptRecovery } from "../main/storage/feature-namespace.js";
import { platformHost } from "../main/platform-host.js";
import { SESSION_DAMAGED } from "../shared/session-unreadable.js";
import { SessionMetadataUnreadableError, knownMetadata, metadataIfReadable, unreadableCode, type SessionMetadataRead } from "./session-metadata-read.js";

const log = createLogger("memory");
const SCHEDULE_RUN_MARKER = '"schedule-run"';

function collectScheduleRun(line: string, records: ScheduleRunRecord[]): void {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return;
  }
  if (!isScheduleRunRecord(row)) return;
  const record = storedSchedule(row);
  if (record) records.push(record);
  else log.warn("Rejected invalid schedule run transcript record");
}

function* transcriptRows(bytes: Buffer, tail?: { torn: boolean }): Generator<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (let start = 0; start < bytes.length;) {
    const next = bytes.indexOf(0x0a, start);
    // A crash can split the last UTF-8 code point. The fatal decoder still
    // rejects bad bytes anywhere else, including the rest of this same row.
    const finalAppend = tail && next < 0;
    const line = decoder.decode(bytes.subarray(start, next < 0 ? bytes.length : next), { stream: finalAppend });
    start = next < 0 ? bytes.length : next + 1;
    if (!line.trim()) {
      if (finalAppend) decoder.decode();
      continue;
    }
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch (error) {
      if (!finalAppend || !(error instanceof SyntaxError)
        || !line.trimStart().startsWith("{") || line.trimEnd().endsWith("}")) throw error;
      tail.torn = true;
      return;
    }
    // Do not accept stray partial bytes following an otherwise complete row.
    if (finalAppend) decoder.decode();
    yield row;
  }
}

// The ordinary loader and the backup decision must agree on every skipped row.
// Older tool calls only carried an id. Attachment policy still runs on restore.
function isTranscriptMessage(row: unknown): boolean {
  if (!isRecord(row)) return false;
  if (row.role === "user") return typeof row.content === "string" || Array.isArray(row.content);
  if (typeof row.content !== "string") return false;
  if (row.role === "tool_result") return typeof row.toolUseId === "string" && row.toolUseId.length > 0;
  return row.role === "assistant" && (row.toolCalls == null || (Array.isArray(row.toolCalls)
    && row.toolCalls.every(call => isRecord(call) && typeof call.id === "string" && call.id.length > 0)));
}

function needsSalvage(bytes: Buffer): boolean {
  try {
    for (const row of transcriptRows(bytes)) {
      if (isScheduleRunRecord(row) ? !storedSchedule(row) : !isTranscriptMessage(row)) return true;
    }
    return false;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return true;
    throw error;
  }
}

// Display readers can salvage rows. A child about to resume or replace an
// unfamiliar transcript must prove the entire file readable before recovery.
function readChildTranscript(bytes: Buffer, messages?: unknown[]) {
  const tail = { torn: false };
  const records: ScheduleRunRecord[] = [];
  let hasMessage = false;
  try {
    for (const row of transcriptRows(bytes, tail)) {
      if (isScheduleRunRecord(row)) {
        const record = storedSchedule(row);
        if (!record) throw new TypeError();
        records.push(record);
        continue;
      }
      if (!isTranscriptMessage(row)) throw new TypeError();
      hasMessage = true;
      messages?.push(row);
    }
  } catch {
    throw new SessionTranscriptCorruptError("Invalid child transcript");
  }
  if (!hasMessage) throw new SessionTranscriptCorruptError("Empty child transcript");
  return { records, torn: tail.torn };
}

// A replacement already has the previous bytes for the unchanged-file comparison.
function schedulesInBuffer(bytes: Buffer): ScheduleRunRecord[] {
  const records: ScheduleRunRecord[] = [];
  for (let cursor = 0; cursor < bytes.length;) {
    const hit = bytes.indexOf(SCHEDULE_RUN_MARKER, cursor);
    if (hit < 0) break;
    const start = bytes.lastIndexOf(0x0a, hit) + 1;
    const newline = bytes.indexOf(0x0a, hit);
    const end = newline < 0 ? bytes.length : newline;
    collectScheduleRun(bytes.toString("utf8", start, end), records);
    cursor = end + 1;
  }
  return records;
}

// Track written row ids plus file size and mtime; append completion-order results only while the prior prefix remains valid.
interface TranscriptWriteState {
  ids: string[];
  size: number;
  mtimeMs: number;
  writer: symbol;
  version?: string;
  snapshot?: number;
}
const transcriptWriteStates = new Map<string, TranscriptWriteState>();
// A process-local open journal marks a live turn; never recover its sidecar as an orphan.
export const liveTurnJournals = new Map<string, number>();
const unpublishedCapturesByDirectory = new Map<string, Map<string, Set<string>>>();

interface ArtifactReferences {
  captureIds: Set<string>;
  resultKeys: Set<string>;
}

// Include replacement and change identity so a same-size rewrite with a restored mtime invalidates ownership.
function fileVersion(path: string): string | undefined {
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (file) return versionOf(file);
}

export function versionOf(file: BigIntStats): string {
  return `${file.size}:${file.mtimeNs}:${file.ctimeNs}:${file.dev}:${file.ino}`;
}

function usageVersion(fd: number, journalPath?: string): string | undefined {
  try {
    const file = fstatSync(fd, { bigint: true });
    if (journalPath && lstatSync(journalPath, { throwIfNoEntry: false })) return undefined;
    if (file.isFile()) return versionOf(file);
  } catch (error) {
    // An inconclusive probe leaves the ordinary reader to determine what is readable.
    if (!isSessionIoError(error)) throw error;
  }
  return undefined;
}

// A failed sidecar probe cannot prove a cache hit. Let the metadata reader report the I/O error.
function metadataVersion(path: string): string | undefined {
  try {
    return fileVersion(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).syscall !== "stat") throw error;
    return undefined;
  }
}

export interface FileSnapshot {
  content: string;
  mtime: Date;
  mtimeMs: number;
  size: number;
  tooLarge: boolean;
}

function statPathIfPresent(path: string): Omit<FileSnapshot, "content" | "tooLarge"> | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    return { mtime: stat.mtime, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function readdirIfPresent(path: string): string[] {
  try {
    return readdirSync(path);
  } catch (err) {
    if (isMissingPathError(err)) return [];
    throw err;
  }
}

export function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if (!isMissingPathError(err)) throw err;
  }
}

export function sha256Text(content: string): string {
  return sha256Hex(content);
}

export function normalizeMetadataString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxChars) : undefined;
}

export const MAX_PROJECT_ROOT_CHARS = 2_048;

export const MAX_PROJECT_NAME_CHARS = 120;

export function getFileMtimeMs(path: string): number {
  try {
    return statPathIfPresent(path)?.mtimeMs ?? -1;
  } catch {
    return -1;
  }
}

function readUtf8FileIfPresent(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  }
}

export interface SessionSearchEntry {
  sessionId: string;
  title?: string;
  matchedMessage: string;
  timestamp: string;
  sessionKind: SessionKind;
}

export interface ToolResultArtifact {
  toolUseId: string;
  toolName?: string;
  content: string;
  truncated: ToolResultTruncatedInfo;
  sha256: string;
  createdAt: string;
}

// Session family depends on the owning store as well as metadata; identical kinds can name different namespaces.
export type SessionNamespace = "main" | "side-chat" | "subagent";

// Classify spawned conversations from their host-written origin.
export function sessionFamilyOf(
  namespace: SessionNamespace,
  session: Pick<SessionListEntry, "sessionKind" | "workBoardItemId" | "originSessionId">,
): SessionFamily | null {
  if (namespace === "side-chat") return "side-chat";
  if (namespace === "subagent") {
    return session.workBoardItemId !== undefined ? "work-board" : isValidSessionId(session.originSessionId) ? "subagent" : null;
  }
  if (session.sessionKind === "main") return "main";
  if (session.sessionKind === "routine") return "routine";
  return null;
}

// Assemble one shared conversation row for sidebar and panel consumers.
export function toSessionListRow(
  namespace: SessionNamespace,
  session: SessionListEntry,
): SessionListRow | null {
  const family = sessionFamilyOf(namespace, session);
  if (family === null) return null;
  return {
    id: session.id,
    modifiedAt: session.modifiedAt.toISOString(),
    title: session.title,
    ...(session.preview ? { preview: session.preview.slice(0, 200) } : {}),
    sessionKind: session.sessionKind,
    family,
    ...(session.workBoardItemId !== undefined ? { workBoardItemId: session.workBoardItemId } : {}),
    // Reuse the host-written conversation origin; checkpoint ancestry is separate.
    ...((family === "side-chat" || family === "subagent") && session.originSessionId
      ? { originSessionId: session.originSessionId }
      : {}),
    ...(family === "side-chat" && session.paneTabId ? { paneTabId: session.paneTabId } : {}),
    ...(session.routineId ? { routineId: session.routineId } : {}),
    ...(session.routineTitle ? { routineTitle: session.routineTitle } : {}),
    ...(session.routineFiredAt ? { routineFiredAt: session.routineFiredAt } : {}),
    ...(session.projectRoot ? { projectRoot: session.projectRoot } : {}),
    ...(session.projectName ? { projectName: session.projectName } : {}),
    ...(session.branchedFromCompactNum !== undefined
      ? { branchedFromCompactNum: session.branchedFromCompactNum }
      : {}),
    ...(session.branchedAt ? { branchedAt: session.branchedAt } : {}),
    ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
    ...(session.unreadSince ? { unreadSince: session.unreadSince } : {}),
  };
}

// Restore only panel row fields; load the child transcript separately on demand.
export interface RestoredSubAgentSession {
  spawnId: string;
  childSessionId: string;
  title: string;
  modifiedAt: Date;
  taskState?: A2AProjectedTaskState;
  toolUseId?: string;
  model?: SubAgentModel;
}

export interface ListSessionsOptions {
  kind?: SessionKind | "all";
  // True selects item runs; false selects children with a conversation origin.
  workBoardRuns?: boolean;
  originSessionId?: string;
  routineId?: string;
  projectRoot?: string;
  includeUnscoped?: boolean;
  limit?: number;
  before?: Date;
  beforeId?: string;
  after?: Date;
}

export interface MainActiveSessionState {
  mainActiveSessionId: string | null;
  mainActiveMode: "resume" | "fresh";
  updatedAt: string;
}

type SessionSummary = Pick<SessionListEntry, "title" | "preview">;

export interface SessionListEntry {
  id: string;
  modifiedAt: Date;
  title: string;
  preview: string;
  sessionKind: SessionKind;
  // Derive workBoardItemId only from a host-created run origin.
  workBoardItemId?: number;
  // The host-written terminal or page identity, kept in side-chat list rows.
  paneTabId?: string;
  // Carry conversation origins only when they are valid session ids; item origins use workBoardItemId.
  originSessionId?: string;
  routineId?: string;
  routineTitle?: string;
  routineFiredAt?: string;
  projectRoot?: string;
  projectName?: string;
  // Fork provenance is not chronological continuity and must not drive previous-session loading.
  parentSessionId?: string;
  branchedFromCompactNum?: number;
  archivedAt?: string;
  unreadSince?: string;
  branchedAt?: string;
}

export interface Checkpoint {
  /** Page older turns from the retained source, without adding them to model input. */
  archivedHistory?: ArchivedHistory;
  id: string;
  triggeredAt: string;
  trigger: CheckpointTrigger;
  // Trigger-time usage ratio determines checkpoint summary depth.
  ctxUsageAtTrigger: number;
  // No summary below the minimum context threshold; compact checkpoints store the rendered boundary preamble.
  summary: string | null;
  messageCountAtTrigger: number;
  compactNum?: number;
}

export type SessionToolHelp = "standard" | "compact" | "compact-result-read" | "compact-reference-catalog" | "compact-file-batches";

function isSessionToolHelp(value: unknown): value is SessionToolHelp {
  return value === "standard" || value === "compact" || value === "compact-result-read"
    || value === "compact-reference-catalog" || value === "compact-file-batches";
}

// Metadata may be partial; missing kind normalizes without inferring chronological continuity.
export interface SessionMetadata {
  /** Absent on older conversations, which always retain standard tool descriptions. */
  toolHelp?: SessionToolHelp;
  sessionKind?: SessionKind;
  routineId?: string;
  routineTitle?: string;
  routineFiredAt?: string;
  projectRoot?: string;
  projectName?: string;
  parentSessionId?: string;
  // Bound the inherited rolling summary on write.
  summaryPreamble?: string;
  checkpoints?: Checkpoint[];
  // Explicit titles override derived titles and share their length cap.
  title?: string;
  // The archive timestamp is the flag; absence means unarchived.
  archivedAt?: string;
  // Unread is user-managed; no automatic reader clears it.
  unreadSince?: string;
  // Host-written pane identity restores the newest unarchived match and clears when the pane starts fresh.
  paneTabId?: string;
  branchedFromCompactNum?: number;
  branchedAt?: string;
  // Resume must restore the frozen permission scope from child-only host-written metadata.
  sourceTools?: string[];
  subAgentUnattended?: true;
  profileModel?: string;
  profileMode?: string;
  /** Parent chat session or host-minted internal A2A origin bound to this child. */
  originSessionId?: string;
  /** Host-only A2A profile handler id. Never populated from remote context ids. */
  a2aWireHandlerId?: string;
  /** Host-minted A2A origin; must match originSessionId for wire-bound tasks. */
  a2aWireInternalOrigin?: string;
  originToolUseId?: string;
  spawnId?: string;
  // Keep the sub-agent display title separate from the capped session-list title.
  subAgentTitle?: string;
  // Only budget continuations spend MAX_RESUMES.
  budgetResumeCount?: number;
  /** Number of question answers accepted; independent from MAX_RESUMES. */
  questionAnswerCount?: number;
  // Legacy and current resume counters fail closed on the greater compatible value.
  resumeCount?: number;
  // Count assistant rounds cumulatively across spawn and every resume segment.
  cumulativeRounds?: number;
  /** Last durable A2A projection. Only INPUT_REQUIRED is resumable. */
  subAgentTaskState?: A2AProjectedTaskState;
  subAgentSuspensionReason?: SubAgentSuspensionReason;
  subAgentSuspensionPrompt?: string;
  // Completed tasks remain in list order; completion changes state rather than deleting rows.
  tasks?: SessionTaskItem[];
  // Persist goal revival rounds so restart cannot reset the budget.
  goal?: SessionGoal;
  /** The conversation's own model route; absent follows Settings. */
  chatRoute?: ChatRouteRef;
  /** Why it runs there, when the orchestrator or the person picked. */
  modelPick?: ModelPick;
  /** The person keeps the sub-agents of this conversation on the model in Settings. */
  subAgentsOnHard?: true;
  /** A resumed conversation keeps its tool list stable even if a server went away. */
  extensionToolsHeldBack?: true;
}

function asTerminalA2ATaskState(value: unknown): A2AProjectedTaskState | undefined {
  if (
    typeof value !== "string"
    || !(A2A_PROJECTED_TASK_STATE_VALUES as readonly string[]).includes(value)
  ) {
    return undefined;
  }
  const state = value as A2AProjectedTaskState;
  return isA2ATerminalTaskState(state) ? state : undefined;
}

function hasA2AWireIdentity(metadata: Partial<SessionMetadata>): boolean {
  return metadata.a2aWireHandlerId !== undefined
    || metadata.a2aWireInternalOrigin !== undefined;
}

interface DetachedWireTerminalTombstone {
  taskState: A2AProjectedTaskState;
  handlerId: string;
  internalOrigin: string;
  originSessionId: string;
  sourceTools: string[];
  subAgentTitle?: string;
}

function detachProjectBinding<T extends object>(
  metadata: T,
  terminalTombstone?: A2AProjectedTaskState,
): T {
  const next = { ...metadata } as T & Partial<SessionMetadata>;
  delete next.projectRoot;
  delete next.projectName;

  if (hasA2AWireIdentity(next)) {
    // Workspace removal cancels only live tasks; preserve the first terminal projection across restart.
    next.subAgentTaskState = asTerminalA2ATaskState(terminalTombstone)
      ?? asTerminalA2ATaskState(next.subAgentTaskState)
      ?? A2ATaskState.CANCELED;
    delete next.subAgentSuspensionReason;
    delete next.subAgentSuspensionPrompt;
  }

  return next;
}

function applyDetachedWireTerminalTombstone<T extends object>(
  metadata: T,
  tombstone: DetachedWireTerminalTombstone,
): T {
  return detachProjectBinding(
    {
      ...metadata,
      sessionKind: "subagent",
      sourceTools: [...tombstone.sourceTools],
      originSessionId: tombstone.originSessionId,
      a2aWireHandlerId: tombstone.handlerId,
      a2aWireInternalOrigin: tombstone.internalOrigin,
      ...(tombstone.subAgentTitle !== undefined
        ? { subAgentTitle: tombstone.subAgentTitle }
        : {}),
    },
    tombstone.taskState,
  );
}
const MAX_SESSION_TITLE_CHARS = 80;

// Own session-file limits here and share them with import validation.
export const MAX_SESSION_FILE_BYTES = 5_000_000;
const MAX_SUMMARY_PREAMBLE_CHARS = 8_000;
const MAX_A2A_WIRE_ID_CHARS = 256;
const ACTIVE_SESSION_STATE_FILE = ".active-session.json";

// Child origins may name a parent session or work-board item; conversation readers still require session ids.
function isPersistedOriginSessionId(id: unknown): id is string {
  return isValidSessionId(id) || parseWorkBoardOriginSessionId(id) !== null;
}
function isValidA2AWireHandlerId(id: unknown): id is string {
  return typeof id === "string"
    && A2A_HANDLER_ID_PATTERN.test(id)
    && maskSensitiveData(id).detections.length === 0;
}
function isValidA2AWireMetadataId(id: unknown): id is string {
  return isValidSessionId(id)
    && id.length <= MAX_A2A_WIRE_ID_CHARS
    && isSafeStructuralId(id);
}

// Keep collision and DLP retry budgets independent; identity collisions do not imply sensitive digests.
const LEGACY_ROW_ID_MAX_DLP_ATTEMPTS = 8;
const LEGACY_ROW_ID_MAX_COLLISION_ATTEMPTS = 64;

function rowIdCandidate(sessionId: string, seed: string | number, step: number): string {
  return `row-${hash("sha256", `${sessionId}:${seed}:${step}`, "hex").slice(0, 32)}`;
}

// Derive ids for unlabelled disk rows deterministically; live in-memory rows use the separate random minter.
function legacyRowId(sessionId: string, index: number, taken: Pick<ReadonlySet<string>, "has">): string {
  for (let collision = 0; collision < LEGACY_ROW_ID_MAX_COLLISION_ATTEMPTS; collision += 1) {
    const candidate = dlpSafeCandidate((dlpAttempt) => {
      // Keep the candidate counter flat so existing deterministic ids remain stable.
      const step = collision * LEGACY_ROW_ID_MAX_DLP_ATTEMPTS + dlpAttempt;
      return rowIdCandidate(sessionId, index, step);
    }, LEGACY_ROW_ID_MAX_DLP_ATTEMPTS);
    // Null means every generated candidate failed DLP; another collision round cannot help.
    if (candidate === null) break;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error("[legacy-row-id] could not derive a redaction-safe row identity");
}

// Recovered rows need deterministic ids so independent readers agree before persistence.
export function derivedRowId(sessionId: string, seed: string): string {
  const candidate = dlpSafeCandidate(
    (attempt) => rowIdCandidate(sessionId, seed, attempt),
    LEGACY_ROW_ID_MAX_DLP_ATTEMPTS,
  );
  if (candidate === null) throw new Error("[derived-row-id] could not derive a redaction-safe row identity");
  return candidate;
}

// Independent history and resume readers must derive the same identity for legacy rows.
function stampLargeRowId(sessionId: string, offset: number, message: unknown): unknown {
  if (!isRecord(message)) return message;
  const meta = isRecord(message.meta) ? message.meta : {};
  if (typeof meta.messageId === "string" && meta.messageId) return message;
  return { ...message, meta: { ...meta, messageId: derivedRowId(sessionId, `large-row:${offset}`) } };
}

function stampLegacyRowIds(sessionId: string, messages: unknown[]): unknown[] {
  const taken = new Set<string>();
  const keepsOwnId = new Array<boolean>(messages.length).fill(false);

  // Reserve every stored id before deriving any; synthetic earlier rows must not displace durable later ids.
  messages.forEach((message, index) => {
    if (!isRecord(message)) return;
    const meta = isRecord(message.meta) ? message.meta : undefined;
    const existing = meta?.messageId;
    if (typeof existing !== "string" || existing.length === 0) return;
    // A file can still carry the same id twice; there the first occurrence keeps
    // it and the rest are re-minted below.
    if (taken.has(existing)) return;
    taken.add(existing);
    keepsOwnId[index] = true;
  });

  return messages.map((message, index) => {
    if (!isRecord(message) || keepsOwnId[index]) return message;
    const meta = isRecord(message.meta) ? message.meta : undefined;
    const messageId = legacyRowId(sessionId, index, taken);
    taken.add(messageId);
    return { ...message, meta: { ...(meta ?? {}), messageId } };
  });
}

function isCompactBoundaryRecord(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const meta = isRecord(value.meta) ? value.meta : {};
  return value.role === "user" && meta.compactBoundary === true;
}

function isRenderableUserRecord(value: unknown): value is Record<string, unknown> & {
  role: "user";
  content: unknown;
} {
  return isRecord(value) && value.role === "user" && "content" in value && !isCompactBoundaryRecord(value);
}

function findLatestRenderableUserRecord(messages: readonly unknown[]): unknown | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (isRenderableUserRecord(message)) return message;
  }
  return null;
}

function isToolResultRecord(value: unknown): value is Record<string, unknown> & {
  role: "tool_result";
  toolUseId: string;
  content: string;
} {
  return (
    isRecord(value) &&
    value.role === "tool_result" &&
    typeof value.toolUseId === "string" &&
    typeof value.content === "string"
  );
}

function recoverBackgroundShellRow(line: string, shellId: string, recovery: BackgroundShellRecovery): string {
  if (!line.includes(shellId)) return line;
  let row: unknown;
  let result: unknown;
  let contentSuffix: string;
  try {
    row = JSON.parse(line);
    if (!isToolResultRecord(row) || row.toolName !== "bash") return line;
    const suffixIndex = row.content.indexOf("\n");
    const end = suffixIndex === -1 ? row.content.length : suffixIndex;
    result = JSON.parse(row.content.slice(0, end));
    contentSuffix = row.content.slice(end);
  } catch {
    return line;
  }
  if (!isRecord(result) || result.backgrounded !== true || result.shellId !== shellId ||
    (result.status !== "running" && !(result.status === "interrupted" && result.reason === "host-exit" &&
      result.recovery === "exit-unverified" && recovery === "exit-confirmed"))) return line;
  const content = JSON.stringify({
    backgrounded: true, shellId, status: "interrupted", reason: "host-exit", recovery,
    disposition: "interrupted (app exited)",
  }) + contentSuffix;
  return JSON.stringify({ ...row, content });
}

function normalizeTruncatedInfo(value: unknown): ToolResultTruncatedInfo | null {
  if (!isRecord(value)) return null;
  const { originalLines, originalTokens, originalBytes, trimmedAt } = value;
  if (
    typeof originalLines !== "number" ||
    typeof originalTokens !== "number" ||
    typeof originalBytes !== "number" ||
    !Number.isFinite(originalLines) ||
    !Number.isFinite(originalTokens) ||
    !Number.isFinite(originalBytes)
  ) return null;
  return {
    originalLines,
    originalTokens,
    originalBytes,
    trimmedAt: typeof trimmedAt === "string" ? trimmedAt : new Date(0).toISOString(),
  };
}

function normalizeArtifactUnavailable(value: unknown): ToolResultArtifactUnavailableInfo | null {
  if (!isRecord(value)) return null;
  if (value.reason !== "artifact-too-large") return null;
  if (typeof value.maxBytes !== "number" || !Number.isFinite(value.maxBytes) || value.maxBytes <= 0) {
    return null;
  }
  return { reason: "artifact-too-large", maxBytes: value.maxBytes };
}

function toolUseArtifactKey(toolUseId: string): string {
  return sha256Hex(toolUseId).slice(0, 32);
}

const VALID_CHECKPOINT_TRIGGERS = new Set<CheckpointTrigger>([
  "auto-compact",
  "manual",
]);

function normalizeSessionKind(value: unknown): SessionKind {
  if (value === "main" || value === "routine" || value === "subagent") return value;
  return "main";
}

// Index string content and multipart text fields so search does not lose readable message text.
export function extractSearchableContent(messages: unknown[]): string {
  const parts: string[] = [];
  for (const raw of messages) {
    const message = raw as Record<string, unknown>;
    // The host's stored re-prompt is fixed host text the transcript never shows; it would match every session that has one.
    if (isRecord(message?.meta) && message.meta.reasoningNudge === true) continue;
    const content = message?.content;
    if (typeof content === "string") {
      if (content.trim().length > 0) parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content as Array<Record<string, unknown>>) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join("\n");
}

function matchesSessionScope(
  metadata: SessionMetadata | null,
  options: Pick<ListSessionsOptions, "kind" | "workBoardRuns" | "originSessionId" | "routineId" | "projectRoot" | "includeUnscoped">,
): boolean {
  const kind = options.kind ?? "main";
  const sessionKind = metadata?.sessionKind ?? normalizeSessionKind(undefined);
  if (kind !== "all" && sessionKind !== kind) return false;
  if (
    options.workBoardRuns === true &&
    (sessionKind !== "subagent" || parseWorkBoardOriginSessionId(metadata?.originSessionId) === null)
  ) return false;
  // Ordinary child rows need a conversation origin; board and unattributed sessions stay internal.
  if (options.workBoardRuns === false && !isValidSessionId(metadata?.originSessionId)) return false;
  if (options.originSessionId !== undefined && metadata?.originSessionId !== options.originSessionId) return false;
  if (options.routineId !== undefined && metadata?.routineId !== options.routineId) return false;
  if (
    options.projectRoot !== undefined &&
    !projectRootEquals(metadata?.projectRoot, options.projectRoot) &&
    !(options.includeUnscoped === true && metadata?.projectRoot === undefined)
  ) return false;
  return true;
}

function normalizeCheckpoint(raw: unknown): Checkpoint | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length === 0) return null;
  if (typeof r.triggeredAt !== "string") return null;
  if (!VALID_CHECKPOINT_TRIGGERS.has(r.trigger as CheckpointTrigger)) return null;
  const ctxUsage = r.ctxUsageAtTrigger;
  if (typeof ctxUsage !== "number" || ctxUsage < 0 || ctxUsage > 1) return null;
  if (r.summary !== null && typeof r.summary !== "string") return null;
  const msgCount = r.messageCountAtTrigger;
  if (typeof msgCount !== "number" || msgCount < 0 || !Number.isInteger(msgCount)) return null;
  const archivedHistory = parseArchivedHistory(r.archivedHistory);

  const compactNum =
    typeof r.compactNum === "number" && r.compactNum >= 0 && Number.isInteger(r.compactNum)
      ? r.compactNum
      : undefined;
  return {
    id: r.id,
    triggeredAt: r.triggeredAt,
    trigger: r.trigger as CheckpointTrigger,
    ctxUsageAtTrigger: ctxUsage,
    summary: r.summary as string | null,
    messageCountAtTrigger: msgCount,
    ...(archivedHistory && { archivedHistory }),
    ...(compactNum !== undefined && { compactNum }),
  };
}

// Missing or invalid kind becomes main without routine inference; discard invalid checkpoint entries individually.
export function normalizeSessionMetadata(raw: Record<string, unknown>): SessionMetadata {
  const checkpointsRaw = Array.isArray(raw.checkpoints) ? raw.checkpoints : undefined;
  const checkpoints: Checkpoint[] | undefined = checkpointsRaw
    ? (checkpointsRaw.map(normalizeCheckpoint).filter((c): c is Checkpoint => c !== null))
    : undefined;

  const rawPreamble = typeof raw.summaryPreamble === "string" ? raw.summaryPreamble : undefined;
  const rawTitle = typeof raw.title === "string" ? raw.title.trim() : undefined;
  const rawBranchedFromCompactNum = typeof raw.branchedFromCompactNum === "number" && Number.isInteger(raw.branchedFromCompactNum) && raw.branchedFromCompactNum >= 0
    ? raw.branchedFromCompactNum
    : undefined;
  const rawBranchedAt = typeof raw.branchedAt === "string" ? raw.branchedAt : undefined;
  const routineId = typeof raw.routineId === "string" ? raw.routineId : undefined;
  const projectRoot = normalizeMetadataString(raw.projectRoot, MAX_PROJECT_ROOT_CHARS);
  const projectName = normalizeMetadataString(raw.projectName, MAX_PROJECT_NAME_CHARS);
  // Invalid child resume fields become undefined so malformed metadata cannot widen the frozen permission scope.
  const sourceTools = Array.isArray(raw.sourceTools)
    ? raw.sourceTools.filter((n): n is string => typeof n === "string")
    : undefined;
  const profileModel = typeof raw.profileModel === "string" ? raw.profileModel : undefined;
  const profileMode = typeof raw.profileMode === "string" ? raw.profileMode : undefined;
  const originSessionId = isPersistedOriginSessionId(raw.originSessionId) ? raw.originSessionId : undefined;
  const subAgentTaskState = typeof raw.subAgentTaskState === "string"
    && (A2A_PROJECTED_TASK_STATE_VALUES as readonly string[]).includes(raw.subAgentTaskState)
    ? raw.subAgentTaskState as A2AProjectedTaskState
    : undefined;
  const hasA2AWireHandlerId = raw.a2aWireHandlerId !== undefined;
  const hasA2AWireInternalOrigin = raw.a2aWireInternalOrigin !== undefined;
  let a2aWireHandlerId: string | undefined;
  let a2aWireInternalOrigin: string | undefined;
  const isDetachedA2AWireTask = projectRoot === undefined
    && subAgentTaskState !== undefined
    && isA2ATerminalTaskState(subAgentTaskState)
    && raw.subAgentSuspensionReason === undefined
    && raw.subAgentSuspensionPrompt === undefined;
  if (hasA2AWireHandlerId || hasA2AWireInternalOrigin) {
    if (
      !hasA2AWireHandlerId
      || !hasA2AWireInternalOrigin
      || !isValidA2AWireHandlerId(raw.a2aWireHandlerId)
      || !isValidA2AWireMetadataId(raw.a2aWireInternalOrigin)
      || raw.a2aWireInternalOrigin !== originSessionId
      || (projectRoot === undefined && !isDetachedA2AWireTask)
      || !Array.isArray(raw.sourceTools)
      || !raw.sourceTools.every((tool) =>
        typeof tool === "string" && tool.length > 0 && tool.length <= 256)
    ) {
      throw new Error("invalid A2A wire binding metadata (a2a-wire-binding-invalid)");
    }
    a2aWireHandlerId = raw.a2aWireHandlerId;
    a2aWireInternalOrigin = raw.a2aWireInternalOrigin;
  }
  const originToolUseId = normalizeMetadataString(raw.originToolUseId, 256);
  const spawnId = normalizeMetadataString(raw.spawnId, 128);
  const subAgentTitle = normalizeMetadataString(raw.subAgentTitle, MAX_PROJECT_NAME_CHARS);
  const resumeCount = typeof raw.resumeCount === "number" && Number.isInteger(raw.resumeCount) && raw.resumeCount >= 0
    ? raw.resumeCount
    : undefined;
  const budgetResumeCount = typeof raw.budgetResumeCount === "number" && Number.isInteger(raw.budgetResumeCount) && raw.budgetResumeCount >= 0
    ? raw.budgetResumeCount
    : undefined;
  const questionAnswerCount = typeof raw.questionAnswerCount === "number" && Number.isInteger(raw.questionAnswerCount) && raw.questionAnswerCount >= 0
    ? raw.questionAnswerCount
    : undefined;
  const cumulativeRounds = typeof raw.cumulativeRounds === "number" && Number.isInteger(raw.cumulativeRounds) && raw.cumulativeRounds >= 0
    ? raw.cumulativeRounds
    : undefined;
  const subAgentSuspensionReason = raw.subAgentSuspensionReason === "budget"
    || raw.subAgentSuspensionReason === "question"
    || raw.subAgentSuspensionReason === "provider"
    ? raw.subAgentSuspensionReason
    : undefined;
  const subAgentSuspensionPrompt = normalizeMetadataString(
    raw.subAgentSuspensionPrompt,
    MAX_SUMMARY_PREAMBLE_CHARS,
  );
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks.filter(isSessionTaskItem).map((item) => ({
        id: item.id,
        content: item.content,
        status: item.status,
      }))
    : [];
  // Treat goals as all-or-nothing records; partial records cannot account for revival budgets.
  const goal = isSessionGoal(raw.goal)
    ? {
        text: raw.goal.text,
        status: raw.goal.status,
        ...(raw.goal.pausedBecause === undefined ? {} : { pausedBecause: raw.goal.pausedBecause }),
        round: raw.goal.round,
        ceiling: raw.goal.ceiling,
        createdAt: raw.goal.createdAt,
        updatedAt: raw.goal.updatedAt,
      }
    : undefined;
  return {
    sessionKind: normalizeSessionKind(raw.sessionKind),
    ...(raw.sessionKind === "main" && isSessionToolHelp(raw.toolHelp)
      ? { toolHelp: raw.toolHelp } : {}),
    routineId,
    routineTitle: typeof raw.routineTitle === "string" ? raw.routineTitle : undefined,
    routineFiredAt: typeof raw.routineFiredAt === "string" ? raw.routineFiredAt : undefined,
    projectRoot,
    projectName,
    parentSessionId: isValidSessionId(raw.parentSessionId) ? raw.parentSessionId : undefined,
    summaryPreamble: rawPreamble !== undefined
      ? rawPreamble.slice(0, MAX_SUMMARY_PREAMBLE_CHARS)
      : undefined,
    checkpoints: checkpoints && checkpoints.length > 0 ? checkpoints : undefined,
    title: rawTitle && rawTitle.length > 0 ? rawTitle.slice(0, MAX_SESSION_TITLE_CHARS) : undefined,
    branchedFromCompactNum: rawBranchedFromCompactNum,
    branchedAt: rawBranchedAt,
    sourceTools: a2aWireHandlerId !== undefined
      ? sourceTools
      : sourceTools && sourceTools.length > 0
        ? sourceTools
        : undefined,
    subAgentUnattended: raw.subAgentUnattended === true ? true : undefined,
    profileModel,
    profileMode,
    originSessionId,
    a2aWireHandlerId,
    a2aWireInternalOrigin,
    originToolUseId,
    spawnId,
    subAgentTitle,
    budgetResumeCount,
    questionAnswerCount,
    resumeCount,
    cumulativeRounds,
    subAgentTaskState,
    subAgentSuspensionReason,
    subAgentSuspensionPrompt,
    tasks: tasks.length > 0 ? tasks : undefined,
    goal,
    chatRoute: isChatRouteRef(raw.chatRoute) ? raw.chatRoute : undefined,
    modelPick: normalizeModelPick(raw.modelPick),
    subAgentsOnHard: raw.subAgentsOnHard === true ? true : undefined,
    extensionToolsHeldBack: raw.extensionToolsHeldBack === true ? true : undefined,
    archivedAt: typeof raw.archivedAt === "string" ? raw.archivedAt : undefined,
    unreadSince: typeof raw.unreadSince === "string" ? raw.unreadSince : undefined,
    paneTabId: typeof raw.paneTabId === "string" && raw.paneTabId.length > 0 ? raw.paneTabId : undefined,
  };
}

// Never forward JSON.parse diagnostics (they may include private file contents).
export class SessionMetadataCorruptError extends SyntaxError {
  constructor(message: string, readonly malformedJson = false) { super(message); }
}
export class SessionTranscriptCorruptError extends SyntaxError {}

const SESSION_METADATA_FORBIDDEN_KEYS: ReadonlySet<string> = new Set();

export function parseCheckedSessionMetadata(raw: string): Record<string, unknown> {
  const parsed = parseStrictJsonText(raw, {
    maxDepth: 32,
    forbiddenKeys: SESSION_METADATA_FORBIDDEN_KEYS,
    nullPrototypeObjects: true,
    rejectNonFiniteNumbers: true,
    fail: reason => {
      // Only syntax failures identify a damaged file. Do not reparse over a
      // duplicate key, numeric constraint, or nesting limit.
      const syntax = reason.startsWith("expected ") || [
        "invalid string", "control character in string", "unterminated string", "unexpected token", "trailing content",
      ].includes(reason);
      throw new SessionMetadataCorruptError("invalid session metadata", syntax);
    },
  });
  if (!isRecord(parsed)) {
    throw new SessionMetadataCorruptError("session metadata must be an object");
  }
  return parsed;
}

function isDamagedActiveState(raw: string): boolean {
  try {
    const mode = (JSON.parse(raw) as Record<string, unknown>).mainActiveMode;
    return mode !== "resume" && mode !== "fresh";
  } catch {
    return true;
  }
}

function parseSessionMetadataObject(raw: string): Record<string, unknown> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new SessionMetadataCorruptError("invalid session metadata", true);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SessionMetadataCorruptError("session metadata must be an object");
  }
  return parsed;
}

/** Whether stored session metadata belongs to `projectRoot`: the detach and its preview share this. */
function sessionMetadataInProject(parsed: Record<string, unknown>, projectRoot: string): boolean {
  const storedRoot = typeof parsed.projectRoot === "string" ? parsed.projectRoot : undefined;
  return Boolean(storedRoot && projectRootEquals(storedRoot, projectRoot));
}

function normalizeCapture(store: ToolOutputArtifactStore, sessionId: string, message: unknown): unknown {
  if (!isToolResultRecord(message) || !isRecord(message.meta)) return message;
  if (message.meta.outputArtifact === undefined && message.meta.outputArtifactUnavailable !== true) return message;
  const outputArtifact = normalizeToolOutputArtifactInfo(message.meta.outputArtifact);
  if (outputArtifact && store.validateReference(sessionId, message.toolUseId, outputArtifact)) {
    const { outputArtifactUnavailable: _unavailable, serializedStub: _stub, truncated: _truncated, ...meta } = message.meta;
    return { ...message, content: readBoundedTextWindow(message.content, 0, MAX_TOOL_OUTPUT_PREVIEW_CHARS).text, meta: { ...meta, outputArtifact } };
  }
  const { outputArtifact: _invalid, serializedStub: _stub, truncated: _truncated, ...meta } = message.meta;
  return {
    ...message,
    content: readBoundedTextWindow(message.content, 0, MAX_TOOL_OUTPUT_PREVIEW_CHARS).text,
    meta: { ...meta, outputArtifactUnavailable: true },
  };
}

interface SessionFile {
  id: string;
  modifiedAt: Date;
  size: number;
}

function compareSessionFiles(a: SessionFile, b: SessionFile): number {
  return b.modifiedAt.getTime() - a.modifiedAt.getTime() || b.id.localeCompare(a.id);
}

type SessionOrder = { directory: string; files: SessionFile[]; partial?: boolean; current?: () => void };

// Windows can coalesce two updates into a single change-time tick. A
// metadata-only check cannot prove that an unchanged save still owns the
// bytes it just flushed. Reuse the original bytes and bound scratch space.
async function verifySyncedTranscript(path: string, expected: Buffer, verify: () => void): Promise<void> {
  verify();
  const file = await open(path, "r");
  try {
    verify();
    if ((await file.stat()).size !== expected.length) throw new Error("Session size changed during sync");
    const block = Buffer.allocUnsafe(Math.min(128 * 1024, expected.length));
    for (let offset = 0; offset < expected.length;) {
      const { bytesRead } = await file.read(block, 0, Math.min(block.length, expected.length - offset), offset);
      if (!bytesRead || !block.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))) {
        throw new Error("Session content changed during sync");
      }
      offset += bytesRead;
    }
  } finally {
    await file.close();
  }
  verify();
}

type MetadataReader = (id: string) => SessionMetadata | null;

const SEARCH_REPAIR_INTENT = ".search-repair.json";

export interface TranscriptReplacement {
  replace(lines: string): Promise<void>;
  verifyUnchanged?(): void;
}

/** Set only at publication. A replacement owner may verify these exact
 * prepared bytes, but must never replay an indeterminate input grant. */
export interface SessionInputPublication {
  expected?: { lines: string; guarded: boolean };
}

interface SessionTurnOwner {
  begin(home: string, sessionId: string, stop?: AbortSignal): Promise<() => Promise<void>> | undefined;
  signal(): AbortSignal | undefined;
}

export class SessionRepository {
  private readonly turnOwner?: SessionTurnOwner;
  /** Conversations whose last save failed, and whether the person was told. */
  private readonly unsaved = new Map<string, boolean>();
  /** Hold the service ticket until the turn settles, including publication. */
  beginOwnedTurn(sessionId: string, stop?: AbortSignal): Promise<() => Promise<void>> | undefined {
    return this.turnOwner?.begin(this.aveDir, sessionId, stop);
  }

  private readonly sessionNamespace: ReturnType<typeof openFeatureNamespace>;
  private readonly writer = Symbol();
  private spawnVersions = new Map<string, { origin: string | undefined; version: string }>();
  protected readonly sessionsDir: string;
  private readonly artifactReferences = new Map<string, ArtifactReferences & { version: string }>();
  private readonly sessionSummaries = new Map<string, SessionSummary & { version: string; hasUser: boolean }>();
  private readonly toolOutputArtifacts: ToolOutputArtifactStore;
  protected readonly unpublishedOutputCaptures: Map<string, Set<string>>;
  // Keep one search index per manager namespace, never a global singleton.
  protected readonly searchIndex: SessionSearchIndex;
  // Root guards block stale writers until re-add; only newly created sessions may bind again.
  protected readonly detachedProjectRoots = new Set<string>();
  // Session tombstones survive root re-add so old conversations remain detached.
  protected readonly detachedProjectRootsBySession = new Map<string, Set<string>>();
  private readonly reportedInterruptedTurnFolds = new Set<string>();
  // Capture policy generation before locking to detect detach/re-add ABA races.
  private readonly projectRootGenerations = new Map<string, number>();
  // Retain terminal state and binding together so late writes cannot regress or reclassify detached wire tasks.
  protected readonly detachedWireTerminalTombstones = new Map<string, DetachedWireTerminalTombstone>();
  private readonly unavailableArchives = new Set<string>();
  private readonly deletingSessions = new Set<string>();
  private isSessionDeletionPending?: (sessionId: string) => boolean;
  private readonly sessionDirectoryIdentity: string;
  private sessionDeleting: ((
    sessionId: string,
    removeArtifacts: () => Promise<void>,
    confirmedScheduleIds?: ReadonlySet<string>,
  ) => Promise<void>) | undefined;
  private paneSessions: { byTab: Map<string, Set<string>>; bySession: Map<string, string> } | null = null;
  protected get checkpointsDir(): string {
    return join(this.sessionsDir, ".checkpoints");
  }

  protected readonly aveDir: string;
  private readonly childStore: boolean;

  constructor(options?: { aveDir?: string; turnOwner?: SessionTurnOwner }) {
    this.turnOwner = options?.turnOwner;
    this.aveDir = resolve(options?.aveDir ?? aveHome());
    this.childStore = basename(this.aveDir) === SUBAGENT_SESSION_NAMESPACE
      && this.aveDir === join(aveHome(), SUBAGENT_SESSION_NAMESPACE);
    this.sessionsDir = sessionStorePath(this.aveDir);
    this.sessionNamespace = openFeatureNamespace("sessions", this.aveDir, { role: "ordinary" });
    this.toolOutputArtifacts = new ToolOutputArtifactStore(this.sessionsDir);
    this.searchIndex = new SessionSearchIndex(this.aveDir);
    ensureSessionDirectory(this.sessionsDir, { recursive: true });
    this.restrictSessionsDirWrites();
    this.sessionDirectoryIdentity = realpathSync(this.sessionsDir);
    this.unpublishedOutputCaptures = unpublishedCapturesByDirectory.get(this.sessionDirectoryIdentity) ?? new Map();
    unpublishedCapturesByDirectory.set(this.sessionDirectoryIdentity, this.unpublishedOutputCaptures);
  }

  protected projectRootGeneration(key: string): number {
    return this.projectRootGenerations.get(key) ?? 0;
  }

  // Use a persistent sidecar lock target; touching a missing metadata path during locking could resurrect deleted state.
  protected sessionMetadataLockPath(sessionId: string): string {
    return join(this.sessionsDir, ".metadata-locks", `${sessionId}.target`);
  }

  protected bumpProjectRootGeneration(key: string): void {
    this.projectRootGenerations.set(key, this.projectRootGeneration(key) + 1);
  }

  protected rememberDetachedWireTerminal(
    sessionId: string,
    metadata: Partial<SessionMetadata>,
  ): DetachedWireTerminalTombstone | undefined {
    const existing = this.detachedWireTerminalTombstones.get(sessionId);
    if (existing) return existing;

    const taskState = asTerminalA2ATaskState(metadata.subAgentTaskState);
    if (
      taskState === undefined
      || typeof metadata.a2aWireHandlerId !== "string"
      || typeof metadata.a2aWireInternalOrigin !== "string"
      || typeof metadata.originSessionId !== "string"
      || metadata.a2aWireInternalOrigin !== metadata.originSessionId
      || !Array.isArray(metadata.sourceTools)
    ) {
      return undefined;
    }
    const tombstone: DetachedWireTerminalTombstone = {
      taskState,
      handlerId: metadata.a2aWireHandlerId,
      internalOrigin: metadata.a2aWireInternalOrigin,
      originSessionId: metadata.originSessionId,
      sourceTools: [...metadata.sourceTools],
      ...(metadata.subAgentTitle !== undefined
        ? { subAgentTitle: metadata.subAgentTitle }
        : {}),
    };
    this.detachedWireTerminalTombstones.set(sessionId, tombstone);
    return tombstone;
  }

  protected lastProjection?: string;
  // An open database prevents removing or replacing the store on Windows.
  protected readonly reuseIndex = process.platform !== "win32";

  protected withOpenIndex<T>(work: (index: SessionSearchIndex) => T): T | undefined {
    if (!this.searchIndex.open()) return;
    try {
      return work(this.searchIndex);
    } finally {
      if (!this.reuseIndex) this.searchIndex.close();
    }
  }

  closeSearchIndex(): void {
    this.cancelSearchReconciliation();
    this.writeOwedSearchRows();
    this.lastProjection = undefined;
    this.searchIndex.close();
  }

  private readonly archivedSearchSources = new ArchivedSearchSources();

  searchSessions(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {}): SessionSearchEntry[] {
    return this.indexedMatches(query, options) ?? [];
  }

  searchSessionsIncludingHistory(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {},
    signal?: AbortSignal): Promise<SessionSearchEntry[] | SessionSearchUnanswered> {
    return this.searchAdmittedHistory(query, options, () => {}, signal);
  }

  protected async searchAdmittedHistory(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped">,
    assertLive: () => void, signal?: AbortSignal,
    readIndex?: () => Promise<{ hits: SessionSearchIndexHit[]; gaps: string[] }>): Promise<SessionSearchEntry[] | SessionSearchUnanswered> {
    if ([...query.trim()].length < 2) return [];
    if (signal?.aborted) return { unanswered: "busy" };
    const large = new Set<string>();
    let matches: SessionSearchEntry[] | undefined;
    try {
      if (readIndex) {
        assertLive();
        const result = await readIndex();
        assertLive();
        if (signal?.aborted) return { unanswered: "busy" };
        for (const id of result.gaps) large.add(id);
        matches = this.presentSearchHits(result.hits);
      } else {
        matches = this.indexedMatches(query, options, id => large.add(id));
      }
    } catch {
      if (signal?.aborted) return { unanswered: "busy" };
      try { assertLive(); } catch { return { unanswered: "busy" }; }
      return { unanswered: "unavailable" };
    }
    if (!matches) return { unanswered: "unavailable" };
    return searchLargeHistory({
      sessions: this.sessionsDir, checkpoints: this.checkpointsDir, query, matches, large, archives: this.archivedSearchSources,
      metadata: id => this.readSessionMetadataForSearch(id),
      allowed: (meta, id) => !this.isIsolatedChild(id) && matchesSessionScope(meta, options),
      latestArchive: id => this.archivedHistoryCheckpoint(id),
      text: row => stripStagedEnvelopeTags(extractSearchableContent([row])), assertLive, signal,
    });
  }

  private indexedMatches(query: string, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped">,
    onGap?: (id: string) => void): SessionSearchEntry[] | undefined {
    // Require two code points; exactly two use LIKE because trigram MATCH requires three.
    if ([...query.trim()].length < 2) return [];
    this.writeOwedSearchRows();
    const rows = this.withOpenIndex(index => index.query(query, {
      kind: options.kind,
      routineId: options.routineId,
      projectRoot: options.projectRoot,
      includeUnscoped: options.includeUnscoped,
    }, onGap));
    return rows && this.presentSearchHits(rows);
  }

  private presentSearchHits(rows: SessionSearchIndexHit[]): SessionSearchEntry[] {
    // Display unwrapped titles and snippets while keeping the raw source tags searchable.
    const visible = this.childStore ? rows.filter(hit => !this.isIsolatedChild(hit.sessionId)) : rows;
    return visible.map((hit) => ({
      ...hit,
      ...(hit.title ? { title: unwrapStagedText(hit.title, t) } : {}),
      matchedMessage: stripStagedEnvelopeTags(hit.matchedMessage),
    }));
  }

  listSessionEntries(limit = 50, options: Pick<ListSessionsOptions, "kind" | "routineId" | "projectRoot" | "includeUnscoped"> = {}): SessionSearchEntry[] {
    const UUID_RE = /^[0-9a-f-]{8,}$/i;
    return this.listSessions({ ...options, limit })
      .filter((session) => UUID_RE.test(session.id))
      .map((session) => ({
        sessionId: session.id,
        title: session.title,
        matchedMessage: session.preview,
        timestamp: session.modifiedAt.toISOString(),
        sessionKind: session.sessionKind,
      }));
  }

  // Crossing the page threshold must not strand a turn between its accepted input
  // and final answer. Only the writer of this exact version can continue it.
  private ownedTranscript(path: string): TranscriptWriteState | undefined {
    const state = transcriptWriteStates.get(path);
    if (state?.writer === this.writer && state.version && state.version === fileVersion(path)) return state;
  }

  protected requiresLargeResume(sessionId: string): boolean {
    return this.isLargeSession(sessionId) && !this.ownedTranscript(join(this.sessionsDir, `${sessionId}.jsonl`));
  }

  private continuesLargeTranscript(path: string, messages: unknown[]): boolean {
    const state = this.ownedTranscript(path);
    if (!state) return false;
    const ids = rowIdsOf(messages);
    if (ids && sessionProgressRows(state.ids, ids, messages)) return true;
    // Compaction may replace the prefix only after this writer saved it.
    const first = messages[0];
    return state.snapshot !== undefined && isCompactBoundaryRecord(first)
      && isRecord(first) && isRecord(first.meta) && first.meta.compactNum === state.snapshot;
  }

  // The first save also settles input admission. A lost receipt is resolved
  // under the existing transcript lock before the caller can accept input.
  async saveSession(sessionId: string, messages: unknown[], hint?: "before-journal"): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`saveSession: invalid sessionId "${sessionId}"`);
    }
    const targetPath = join(this.sessionsDir, `${sessionId}.jsonl`);
    const input: SessionInputPublication | undefined = hint === "before-journal" ? {} : undefined;
    try {
      await this.withLiveOwner(sessionId, () => withFileLock(targetPath, async () => {
        // A restored owner gets fresh authority, but no second write after a lost grant.
        if (input?.expected) return this.confirmSessionInput(sessionId, targetPath, input.expected);
        try {
          await this.saveSessionLocked(sessionId, targetPath, messages.slice(), undefined, hint, undefined, input);
        } catch (error) {
          if (!input?.expected) throw error;
          await this.confirmSessionInput(sessionId, targetPath, input.expected);
        }
      }, { createTarget: false }));
    } catch (error) {
      if (!input?.expected) throw error;
      // Includes loss of the file lock or owner during verification. Do not
      // surface filesystem paths or transport details in an input response.
      throw new Error("Unable to save session input");
    }
  }

  protected async withLiveOwner<T>(sessionId: string, save: () => Promise<T>): Promise<T> {
    try {
      const result = await save();
      if (result !== "unchanged") this.unsaved.delete(sessionId);
      return result;
    } catch (error) {
      if (!this.unsaved.has(sessionId)) this.unsaved.set(sessionId, false);
      throw error;
    }
  }

  /** Run only on the error path, still under the transcript lock. Derived
   * history (including a recovered journal) is not evidence of a durable row. */
  private async confirmSessionInput(sessionId: string, targetPath: string, expected: { lines: string; guarded: boolean }): Promise<void> {
    const binding = this.bindTranscriptReplacement(sessionId, targetPath);
    if (expected.guarded && !binding.verifyUnchanged) throw new Error("Transcript owner unavailable");
    const initial = lstatSync(targetPath, { bigint: true });
    const verify = () => {
      this.assertSessionWritable(sessionId);
      binding.verifyUnchanged?.();
      const file = lstatSync(targetPath, { bigint: true });
      if (!file.isFile() || file.nlink !== 1n || versionOf(file) !== versionOf(initial)) {
        throw new Error("Transcript changed during input verification");
      }
    };
    verify();
    await syncExistingFile(targetPath);
    await verifySyncedTranscript(targetPath, Buffer.from(expected.lines), verify);
  }

  /** A store without a separate runtime has no additional turn lifetime. */
  get turnOwnerSignal(): AbortSignal | undefined {
    return this.turnOwner?.signal();
  }

  /** Join a profile writer's existing per-transcript queue. An asynchronous
   * replacement can temporarily deny opens even to readers in this process. */
  readAfterPublication<T>(sessionId: string, read: () => T): Promise<T> {
    if (!isValidSessionId(sessionId)) throw new Error("Invalid session id");
    return withInProcessFileQueue(join(this.sessionsDir, `${sessionId}.jsonl`), async () => read());
  }

  /** One warning per conversation until a write actually succeeds. */
  claimUnsavedNotice(sessionId: string): boolean {
    if (this.unsaved.get(sessionId) !== false) return false;
    this.unsaved.set(sessionId, true);
    return true;
  }

  protected async saveSessionLocked(sessionId: string, targetPath: string, messages: unknown[], schedules?: ScheduleRunRecord[], hint?: "before-journal", archiveNumber?: number, input?: SessionInputPublication): Promise<void> {
    const commit = () => this.commitSessionLocked(sessionId, targetPath, messages, schedules, archiveNumber, input);
    if ((hint === "before-journal" || this.isTurnJournalLive(sessionId)) && await this.indexAfterTurn(sessionId, commit)) return;
    await commit();
    this.indexSessionForSearch(sessionId, messages);
  }

  protected async commitSessionLocked(sessionId: string, targetPath: string, messages: unknown[], schedules?: ScheduleRunRecord[], archiveNumber?: number, input?: SessionInputPublication): Promise<void> {
    const retire = this.prepareJournalRetirement(sessionId);
    await this.writeSessionTranscriptLocked(sessionId, targetPath, messages, schedules, archiveNumber, input);
    // A whole-history save may absorb only a journal that preceded it.
    if (retire && !this.isTurnJournalLive(sessionId)) await retire();
  }

  protected prepareJournalRetirement(sessionId: string): (() => void | Promise<void>) | undefined {
    if (this.isTurnJournalLive(sessionId)) return;
    const path = turnInflightPath(this.sessionsDir, sessionId);
    const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!before) return;
    return async () => {
      // The transcript is durable. Cleanup cannot turn it into a failed save,
      // and a wait for a scanner may let a different journal take its place.
      try {
        await retryOnFileLock(async () => {
          if (this.isTurnJournalLive(sessionId)) return;
          const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
          if (current && current.dev === before.dev && current.ino === before.ino && current.birthtimeNs === before.birthtimeNs
            && current.ctimeNs === before.ctimeNs && current.size === before.size) removeTurnInflightRecord(path);
        }, 3);
      } catch {
        log.warn({ sessionId }, "Journal retirement unconfirmed after saving the conversation");
      }
    };
  }

  // The lock serializes app writers. A delayed rename must not overwrite an
  // external replacement, even when an earlier file in a detach batch waited.
  protected replaceSessionFile(
    path: string,
    body: string,
    { version, canCommit, metadataId, expectMissing }: { version?: string; canCommit?: () => boolean; metadataId?: string; expectMissing?: boolean } = {},
  ): Promise<boolean> {
    let checkVersion = version !== undefined || expectMissing === true;
    const stillCurrent = () => {
      const current = fileVersion(path);
      if (checkVersion && current !== version) throw new Error("Session source changed during replacement");
      version = current;
      checkVersion = true;
      return canCommit?.() ?? true;
    };
    if (metadataId !== undefined) {
      const replace = this.bindMetadataReplacement(metadataId, path, stillCurrent);
      if (replace) return replace(body);
    }
    return replaceUtf8FileAtomicIf(path, body, stillCurrent);
  }

  protected bindMetadataReplacement(_sessionId: string, _target: string, _current: () => boolean):
    ((body: string) => Promise<boolean>) | undefined {
    return undefined;
  }

  /** Reconcile only saved result rows. No command output is recovered from the launcher. */
  async recoverBackgroundShell({ sessionId, shellId }: BackgroundShellHandle, recovery: BackgroundShellRecovery): Promise<void> {
    if (!isValidSessionId(sessionId)) throw new TypeError("Invalid background shell session");
    const checkpoints = join(this.checkpointsDir, sessionId);
    const transcript = join(this.sessionsDir, `${sessionId}.jsonl`);
    const paths = [
      transcript,
      ...readdirIfPresent(checkpoints).filter((name) => /^\d+\.jsonl$/u.test(name)).map((name) => join(checkpoints, name)),
    ];
    for (const path of paths) {
      if (!statPathIfPresent(path)) continue;
      await withFileLock(path, async () => {
        // A large checkpoint is the byte-for-byte source archived on resume.
        if (path !== transcript && isLargeSessionFile(path)) return;
        const raw = readUtf8FileIfPresent(path);
        if (raw === null) return;
        const updated = raw.split("\n").map((line) => recoverBackgroundShellRow(line, shellId, recovery)).join("\n");
        if (updated === raw) return;
        await this.withSearchSourceChange(async () => {
          await this.replaceSessionFile(path, updated);
          transcriptWriteStates.delete(path);
        });
      });
    }
  }

  // Rewrite through temp, fsync, and rename so crashes retain a complete prior transcript.
  protected bindTranscriptReplacement(sessionId: string, targetPath: string, _archiveNumber?: number): TranscriptReplacement {
    if (sessionId.startsWith("sub-")) {
      const version = fileVersion(targetPath);
      const verifyUnchanged = () => {
        this.assertSessionWritable(sessionId);
        if (version !== fileVersion(targetPath)) throw new Error("Child transcript changed during save");
      };
      return {
        verifyUnchanged,
        replace: async lines => {
          await replaceUtf8FileAtomicIf(targetPath, lines, () => { verifyUnchanged(); return true; });
        },
      };
    }
    // Replacement holds the transcript lock, so retain its one-second contention budget.
    return { replace: lines => writeUtf8FileAtomic(targetPath, lines, undefined, SYNC_UI_BLOCKING_ATTEMPTS) };
  }

  protected bindSessionRecovery(_id: string, _kind: "session" | "metadata"): RecoveryCopyWriter | undefined {
    return undefined;
  }

  // The existing per-session artifact directory follows conversation deletion.
  private async keepDamagedOriginal(id: string, bytes: Buffer): Promise<void> {
    const path = join(this.sessionsDir, id, "original.damaged-jsonl");
    const saved = await preserveRecoveryCopy(path, bytes, target =>
      preparePrivateFileDirectory(target, () => this.assertSessionWritable(id)), undefined, this.bindSessionRecovery(id, "session"));
    if (saved) reportTranscriptRecovery(saved);
  }

  protected async writeSessionTranscriptLocked(sessionId: string, targetPath: string, messages: unknown[], schedules?: ScheduleRunRecord[], archiveNumber?: number, input?: SessionInputPublication): Promise<void> {
    this.assertSessionWritable(sessionId);
    if (!schedules && this.isLargeSession(sessionId) && !this.continuesLargeTranscript(targetPath, messages)) {
      throw new Error("Large session resume required before saving");
    }
    const publication = this.bindTranscriptReplacement(sessionId, targetPath, archiveNumber);
    const source = !schedules && fileVersion(targetPath);
    const prepared = await this.prepareSessionMessagesForDisk(sessionId, messages);
    let bytes: Buffer | undefined;
    try {
      if (!schedules) bytes = await readFile(targetPath);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
    const child = bytes && sessionId.startsWith("sub-") && !this.ownedTranscript(targetPath)
      ? readChildTranscript(bytes) : undefined;
    const records = schedules ?? child?.records ?? (bytes ? schedulesInBuffer(bytes) : []);
    const lines = `${mergeScheduleRunRecords(prepared.messages, records, (record) => record).map((m) => JSON.stringify(m)).join("\n")}\n`;
    let synced = false;
    if (bytes?.equals(Buffer.from(lines, "utf8"))) {
      if (input) input.expected = { lines, guarded: !!publication.verifyUnchanged };
      publication.verifyUnchanged?.();
      try {
        await syncExistingFile(targetPath);
        synced = true;
      } catch (error) {
        // An identical input may already have been acknowledged by a previous
        // owner. Recheck durability without publishing that input again.
        if (input) throw error;
        // Only a failed sync may use the atomic writer, never a lost owner or changed source.
      }
    }
    if (!synced) {
      if (bytes && (child?.torn || (!sessionId.startsWith("sub-") && !this.ownedTranscript(targetPath) && needsSalvage(bytes)))) {
        publication.verifyUnchanged?.();
        await this.keepDamagedOriginal(sessionId, bytes);
      }
      if (!schedules && source !== fileVersion(targetPath)) throw new Error("Transcript changed during save");
      if (input) input.expected = { lines, guarded: !!publication.verifyUnchanged };
      try {
        await publication.replace(lines);
      } catch (error) {
        // A live grant can still land even if the destination is absent.
        // Only a definite transient refusal can spend one fresh attempt.
        const code = (error as NodeJS.ErrnoException)?.code;
        if (!input || isCommittedAtomicWriteError(error) || code === "AVE_RENAME_UNCONFIRMED"
          || source !== fileVersion(targetPath)) throw error;
        if (code !== "EBUSY" && code !== "EINTR" && code !== "EAGAIN") {
          delete input.expected;
          throw error;
        }
        const verify = () => {
          this.assertSessionWritable(sessionId);
          publication.verifyUnchanged?.();
          const file = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
          if (file) {
            if (!file.isFile() || file.nlink !== 1n || !bytes || versionOf(file) !== source) throw error;
          } else if (bytes || source !== undefined) throw error;
        };
        if (bytes) await verifySyncedTranscript(targetPath, bytes, verify);
        verify();
        // Native bindings own their grant and the original identity. The
        // ordinary local writer needs a predicate at rename, too.
        if (publication.verifyUnchanged) await publication.replace(lines);
        else await replaceUtf8FileAtomicIf(targetPath, lines, () => { verify(); return true; });
      }
    }
    else if (bytes && publication.verifyUnchanged) await verifySyncedTranscript(targetPath, bytes, publication.verifyUnchanged);
    const version = fileVersion(targetPath);
    if (version) this.rememberReferences(targetPath, version, {
      captureIds: prepared.keepCaptureIds, resultKeys: prepared.keepArtifactKeys,
    });
    const checkpoints = this.checkpointReferences(sessionId);
    if (checkpoints) {
      this.cleanupToolResultArtifacts(sessionId, prepared.keepArtifactKeys, checkpoints.resultKeys);
      this.cleanupToolOutputArtifacts(sessionId, prepared.keepCaptureIds, checkpoints.captureIds);
    }
    const ids = rowIdsOf(messages);
    const stat = statPathIfPresent(targetPath);
    if (ids && stat) {
      transcriptWriteStates.set(targetPath, { ids, size: stat.size, mtimeMs: stat.mtimeMs, writer: this.writer, version });
    } else {
      transcriptWriteStates.delete(targetPath);
    }
  }

  // Append only a valid extension of the last written history; otherwise atomically rewrite from the live reader.
  async appendSessionProgress(
    sessionId: string,
    readMessages: unknown[] | (() => unknown[]),
  ): Promise<"appended" | "rewritten" | "unchanged"> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`appendSessionProgress: invalid sessionId "${sessionId}"`);
    }
    const targetPath = join(this.sessionsDir, `${sessionId}.jsonl`);
    return this.withLiveOwner(sessionId, () => withFileLock(targetPath, async () => {
      this.assertSessionWritable(sessionId);
      const onDisk = await stat(targetPath).catch((err: unknown) => {
        if (isMissingPathError(err)) return null;
        throw err;
      });
      // Read history after acquiring the lock so a waiting writer cannot undo a newer saved snapshot.
      const messages = typeof readMessages === "function" ? readMessages() : readMessages;
      const ids = rowIdsOf(messages);
      const known = sessionId.startsWith("sub-") ? this.ownedTranscript(targetPath) : transcriptWriteStates.get(targetPath);
      const rows = ids && known ? sessionProgressRows(known.ids, ids, messages) : null;
      if (onDisk && onDisk.size >= LARGE_SESSION_BYTES && !this.ownedTranscript(targetPath)) {
        throw new Error("Large session resume required before appending");
      }
      if (
        ids
        && known
        && onDisk
        && onDisk.size === known.size
        && onDisk.mtimeMs === known.mtimeMs
        && rows !== null
      ) {
        if (rows.length === 0) return "unchanged";
        return this.appendSessionProgressLocked(sessionId, targetPath, ids, rows, messages);
      }
      await this.rewriteSessionProgressLocked(sessionId, targetPath, messages);
      return "rewritten";
    }, { createTarget: false }));
  }

  protected appendTranscriptRows(
    _sessionId: string, path: string, records: unknown[], _expectedVersion: string | undefined, options: AppendOptions,
  ): Promise<AppendedTranscriptState | undefined> {
    return appendJsonlRecords(path, records, options);
  }

  protected async appendSessionProgressLocked(
    sessionId: string,
    targetPath: string,
    ids: string[],
    rows: unknown[],
    messages: unknown[],
  ): Promise<"appended" | "rewritten"> {
    const prepared = await this.prepareSessionMessagesForDisk(sessionId, rows);
    const cached = this.artifactReferences.get(targetPath);
    const extend = cached && cached.version === fileVersion(targetPath);
    const expected = transcriptWriteStates.get(targetPath)?.version;
    const after = await this.appendTranscriptRows(sessionId, targetPath, prepared.messages, expected,
      { existingOnly: false });
    if (!after) {
      // No command was sent. Never split a large progress group into separate
      // grants, or read a large original into memory for a replacement.
      if (!expected || expected !== fileVersion(targetPath) || this.isLargeSession(sessionId)) {
        throw new Error("Cannot replace an oversized session append");
      }
      await this.writeSessionTranscriptLocked(sessionId, targetPath, messages);
      return "rewritten";
    }
    const version = after.version ?? fileVersion(targetPath);
    transcriptWriteStates.set(targetPath, { ids, ...after, writer: this.writer, version });
    // Progress can land between every pair of tool calls. Extend only a known, durably appended prefix.
    if (extend && version) {
      for (const id of prepared.keepCaptureIds) cached.captureIds.add(id);
      for (const key of prepared.keepArtifactKeys) cached.resultKeys.add(key);
      cached.version = version;
    }
    return "appended";
  }

  protected rewriteSessionProgressLocked(sessionId: string, targetPath: string, messages: unknown[]): Promise<void> {
    return this.writeSessionTranscriptLocked(sessionId, targetPath, messages);
  }

  // Written beside the first provider call and on disk before the first change, so a crash during one remains recoverable.
  async beginTurnJournal(sessionId: string, startedAt: number): Promise<void> {
    if (this.requiresLargeResume(sessionId)) throw new Error("Large session resume required before journaling");
    if (!isValidSessionId(sessionId)) {
      throw new Error(`beginTurnJournal: invalid sessionId "${sessionId}"`);
    }
    const path = turnInflightPath(this.sessionsDir, sessionId);
    liveTurnJournals.set(path, (liveTurnJournals.get(path) ?? 0) + 1);
    try {
      await writeTurnInflightRecord(path, { v: 1, startedAt });
    } catch (error) {
      // The turn runs on without a journal and never ends this one.
      this.endTurnJournal(sessionId);
      throw error;
    }
  }

  // Undefined partial content preserves the in-flight marker.
  async writeTurnPartial(sessionId: string, startedAt: number, partial: TurnInflightPartial | undefined): Promise<void> {
    if (this.requiresLargeResume(sessionId)) throw new Error("Large session resume required before journaling");
    if (!isValidSessionId(sessionId)) {
      throw new Error(`writeTurnPartial: invalid sessionId "${sessionId}"`);
    }
    await writeTurnInflightRecord(
      turnInflightPath(this.sessionsDir, sessionId),
      partial ? { v: 1, startedAt, partial } : { v: 1, startedAt },
    );
  }

  // Deregister the turn but retain recovery evidence until persistence is confirmed.
  endTurnJournal(sessionId: string): void {
    if (!isValidSessionId(sessionId)) return;
    const path = turnInflightPath(this.sessionsDir, sessionId);
    const remaining = (liveTurnJournals.get(path) ?? 1) - 1;
    if (remaining > 0) {
      liveTurnJournals.set(path, remaining);
      return;
    }
    liveTurnJournals.delete(path);
    this.onTurnJournalEnded(sessionId);
  }

  protected onTurnJournalEnded(sessionId: string): void {
    // After the caller has removed the sidecar, which a read would otherwise fold into the finished turn.
    if (this.owedSearchRows.has(sessionId)) setImmediate(() => this.writeOwedSearchRows({ endedOnly: true }));
  }

  // Remove the sidecar only after its owner confirms the transcript contains the turn.
  clearTurnJournal(sessionId: string): void | Promise<void> {
    if (!isValidSessionId(sessionId) || this.isTurnJournalLive(sessionId) || this.requiresLargeResume(sessionId)) return;
    removeTurnInflightRecord(turnInflightPath(this.sessionsDir, sessionId));
  }

  protected isTurnJournalLive(sessionId: string): boolean {
    return liveTurnJournals.has(turnInflightPath(this.sessionsDir, sessionId));
  }

  // Fold only orphaned sidecars into recovered history; live local turns keep their sidecars untouched.
  protected recoverOrphanedTurn(sessionId: string, messages: unknown[]): unknown[] | null {
    if (this.isTurnJournalLive(sessionId)) return null;
    const raw = readUtf8FileIfPresent(turnInflightPath(this.sessionsDir, sessionId));
    if (raw === null) return null;
    const record = parseTurnInflightRecord(raw);
    if (!record) {
      log.warn({ sessionId }, "ignoring unreadable turn in-flight record");
      return null;
    }
    const recovered = recoverInterruptedTurn(
      messages,
      record,
      (seed) => derivedRowId(sessionId, seed),
      { toolResultUnknown: t("be_conversationLoop.hostExitToolResultUnknown") },
    );
    // Every read folds until the next save removes the sidecar; report it once per session.
    if (!this.reportedInterruptedTurnFolds.has(sessionId)) {
      this.reportedInterruptedTurnFolds.add(sessionId);
      log.info("session: recovered an interrupted turn (%d rows -> %d)", messages.length, recovered.length);
    }
    return recovered;
  }

  // Imports require a fresh session id and never overwrite an existing transcript.
  async saveImportedSession(sessionId: string, messages: unknown[]): Promise<void> {
    await this.saveSession(sessionId, messages);
    await this.saveSessionMetadata(sessionId, { sessionKind: "main" });
  }

  // Empty searchable content removes the index row; derive timestamps from transcript mtime, not indexing time.
  protected buildIndexInput(sessionId: string, messages: unknown[], metadata: SessionMetadata | null): IndexedSessionInput | null {
    const content = extractSearchableContent(messages);
    if (!content) return null;
    const summary = this.deriveSessionSummary(sessionId, messages);
    const mtimeMs = getFileMtimeMs(join(this.sessionsDir, `${sessionId}.jsonl`));
    const timestamp = mtimeMs >= 0 ? new Date(mtimeMs).toISOString() : new Date().toISOString();
    return {
      sessionId,
      content,
      timestamp,
      sessionKind: metadata?.sessionKind ?? normalizeSessionKind(undefined),
      ...(metadata?.routineId ? { routineId: metadata.routineId } : {}),
      ...(metadata?.projectRoot ? { projectRoot: metadata.projectRoot } : {}),
      ...(summary.title ? { title: summary.title } : {}),
    };
  }

  protected normalizeSearchMetadata(metadata: Record<string, unknown>): SessionMetadata {
    const { sessionKind, routineId, projectRoot } = metadata;
    if (sessionKind !== undefined && sessionKind !== normalizeSessionKind(sessionKind)
      || routineId !== undefined && (typeof routineId !== "string" || routineId.trim().length === 0)
      || projectRoot !== undefined && (
        typeof projectRoot !== "string" || projectRoot.includes("\0")
        || projectRoot.trim().length === 0 || projectRoot.trim().length > MAX_PROJECT_ROOT_CHARS
      )) {
      throw new SessionMetadataCorruptError("invalid search scope");
    }
    return normalizeSessionMetadata(metadata);
  }

  // null is an absent sidecar. undefined means that its scope could not be verified.
  protected readSessionMetadataForSearch(sessionId: string, _projecting = false): SessionMetadata | null | undefined {
    return knownMetadata(this.readSessionMetadataStrict(sessionId));
  }

  // One index row requires a single text value. Never scan a paged source in a
  // synchronous rebuild or let an old full-text row stand in for it.
  protected sessionSearchInput(sessionId: string, metadata: SessionMetadata | null | undefined, messages?: unknown[]) {
    if (metadata === undefined || this.isIsolatedChild(sessionId)) return null;
    if (metadata?.checkpoints?.some(entry => entry.archivedHistory)) this.archivedSearchSources.add(sessionId);
    if (this.isLargeSession(sessionId)) {
      this.archivedSearchSources.add(sessionId);
      return {
        sessionId, unavailable: true, content: "", timestamp: "",
        sessionKind: metadata?.sessionKind ?? "main", routineId: metadata?.routineId, projectRoot: metadata?.projectRoot,
      } satisfies IndexedSessionInput;
    }
    const rows = messages ?? this.loadSession(sessionId);
    return rows && this.buildIndexInput(sessionId, rows, metadata);
  }

  // Only persisted rows can be reused on rename. Live tool output may have been stripped on disk.
  protected writeSessionSearchRow(sessionId: string, messages?: unknown[]): boolean {
    let metadata: SessionMetadata | null | undefined;
    try {
      metadata = this.readSessionMetadataForSearch(sessionId, true);
    } catch (error) {
      // The row it has names the right kind and project; a new one could not.
      if (error instanceof SessionMetadataUnreadableError) return false;
      throw error;
    }
    const version = messages ? undefined : fileVersion(join(this.sessionsDir, `${sessionId}.jsonl`));
    const projection = metadata !== undefined && version && !metadata?.checkpoints && !fileVersion(turnInflightPath(this.sessionsDir, sessionId))
      ? JSON.stringify([sessionId, version, metadata?.sessionKind ?? "main", metadata?.routineId, metadata?.projectRoot])
      : undefined;
    // The index may have been replaced between operations while the transcript stayed unchanged.
    if (projection && this.lastProjection === projection && this.searchIndex.hasSession(sessionId)) return true;
    this.lastProjection = undefined;
    const input = this.sessionSearchInput(sessionId, metadata, messages);
    if (!input) return this.searchIndex.deleteSessionAdmitted(sessionId);
    if (!this.searchIndex.upsertSessionAdmitted(input)) return false;
    this.lastProjection = projection;
    return true;
  }

  protected indexSessionForSearch(sessionId: string, messages?: unknown[]): void {
    const written = this.withOpenIndex(() => this.writeSessionSearchRow(sessionId, messages));
    if (written && !this.isTurnJournalLive(sessionId) && this.owedSearchRows.delete(sessionId)) this.settleOwedSearchRows();
  }

  /** Rows to write when their turn ends, with the transcript version a search during the turn already wrote. */
  private readonly owedSearchRows = new Map<string, string | undefined>();
  /** Saves on their way to disk, by conversation; their rows are owed as soon as they land. */
  private readonly savingSearchRows = new Map<string, number>();
  /**
   * The repair marker names the owed conversations only, so the next start brings those up to date and nothing else. False
   * while the marker stands for a whole rebuild, which only that rebuild may end.
   */
  private ownsRepairMarker = false;
  /** The conversations the marker on disk names, valid while no marker write is running. */
  private namedInMarker: ReadonlySet<string> = new Set();
  private markerWrites = 0;
  private markerWritten: Promise<unknown> = Promise.resolve();
  /** Boot checks this store's index, so a marker left behind is acted on at the next start. */
  private bootChecksIndex = false;

  /**
   * Save now and write the search row once the turn's journal has closed, as Windows does: indexing a long conversation then
   * holds up neither its model request nor the answer, and a turn writes its row once. The repair marker names the
   * conversation durably before the save and until its row is written, so after an app that ends in between the next start
   * writes that row; within this run every search, and closing the index, brings the row up to date first.
   * False, with nothing written, when boot does not check this store or the marker could not be published.
   */
  private async indexAfterTurn(sessionId: string, write: () => Promise<void>): Promise<boolean> {
    if (!this.bootChecksIndex) return false;
    this.savingSearchRows.set(sessionId, (this.savingSearchRows.get(sessionId) ?? 0) + 1);
    try {
      // Without a marker the row is written with the save, as for any other one.
      if (!await this.nameInRepairMarker(sessionId)) return false;
      try {
        await write();
      } finally {
        // A failed write may still have replaced the file; the row then follows what is on disk.
        this.owedSearchRows.set(sessionId, undefined);
      }
      return true;
    } finally {
      const saving = (this.savingSearchRows.get(sessionId) ?? 1) - 1;
      if (saving > 0) this.savingSearchRows.set(sessionId, saving);
      else this.savingSearchRows.delete(sessionId);
      this.settleOwedSearchRows();
    }
  }

  private async nameInRepairMarker(sessionId: string): Promise<boolean> {
    // A marker for a whole rebuild covers every conversation.
    if (!this.ownsRepairMarker && this.hasSearchRepairIntent()) return true;
    this.ownsRepairMarker = true;
    if (this.markerWrites === 0 && this.namedInMarker.has(sessionId)) return true;
    try {
      await this.writeOwedMarker();
    } catch {
      return false;
    }
    return this.ownsRepairMarker ? this.namedInMarker.has(sessionId) : this.hasSearchRepairIntent();
  }

  /** One at a time, each with the names owed when it starts, so that a late write cannot drop a newer name. */
  private writeOwedMarker(): Promise<void> {
    this.markerWrites += 1;
    const written = this.markerWritten.then(async () => {
      try {
        if (!this.ownsRepairMarker) return;
        const names = new Set([...this.owedSearchRows.keys(), ...this.savingSearchRows.keys()]);
        if (names.size === 0) this.removeOwedMarker();
        else if (await this.sessionNamespace.writeExistingJson(SEARCH_REPAIR_INTENT, { owed: [...names] }, () => this.ownsRepairMarker)) {
          this.namedInMarker = names;
        }
      } finally {
        this.markerWrites -= 1;
      }
    });
    this.markerWritten = written.catch(() => {});
    return written;
  }

  private removeOwedMarker(): void {
    this.ownsRepairMarker = false;
    this.namedInMarker = new Set();
    this.clearSearchRepairIntent();
  }

  /** The conversations a marker names, or undefined for one that asks for a whole rebuild or cannot be read. */
  protected readOwedMarker(): string[] | undefined {
    try {
      const marker: unknown = JSON.parse(readFileSync(join(this.sessionsDir, SEARCH_REPAIR_INTENT), "utf8"));
      if (!isRecord(marker) || !Array.isArray(marker.owed) || marker.owed.length === 0) return undefined;
      const ids = marker.owed.filter((id): id is string => typeof id === "string" && isValidSessionId(id));
      return ids.length === marker.owed.length ? ids : undefined;
    } catch {
      return undefined;
    }
  }

  /** A running turn's row stays owed after a search wrote it, because the turn still appends to the transcript. */
  private writeOwedSearchRows({ endedOnly = false } = {}): void {
    for (const [sessionId, written] of [...this.owedSearchRows]) {
      const live = this.isTurnJournalLive(sessionId);
      const version = fileVersion(join(this.sessionsDir, `${sessionId}.jsonl`));
      if (live && (endedOnly || (version !== undefined && written === version))) continue;
      try {
        if (!this.withOpenIndex(() => this.writeSessionSearchRow(sessionId))) continue;
      } catch (error) {
        // The marker keeps its name, so the next start tries again.
        log.warn("search row for a saved conversation was not written: %s", (error as Error).message);
        continue;
      }
      if (live) this.owedSearchRows.set(sessionId, version);
      else this.owedSearchRows.delete(sessionId);
    }
    this.settleOwedSearchRows();
  }

  /** Keeps the names in the marker to those still owed; a name left too long costs one more row at the next start, never a missing one. */
  private settleOwedSearchRows(): void {
    if (!this.ownsRepairMarker) return;
    if (this.markerWrites === 0) {
      if (this.owedSearchRows.size === 0 && this.savingSearchRows.size === 0) {
        this.removeOwedMarker();
        return;
      }
      const names = new Set([...this.owedSearchRows.keys(), ...this.savingSearchRows.keys()]);
      if (names.size === this.namedInMarker.size && [...names].every((id) => this.namedInMarker.has(id))) return;
    }
    void this.writeOwedMarker().catch((error: unknown) => {
      log.warn("search repair marker was not updated: %s", (error as Error).message);
    });
  }

  protected hasSearchRepairIntent(): boolean {
    return lstatSync(join(this.sessionsDir, SEARCH_REPAIR_INTENT), { throwIfNoEntry: false }) !== undefined;
  }

  protected markSearchRepair(): void {
    // Names are not enough while the index is replaced: from here the marker stands for a whole rebuild.
    if (!this.hasSearchRepairIntent() || this.readOwedMarker() !== undefined) this.sessionNamespace.writeExistingJsonSync(SEARCH_REPAIR_INTENT, true);
    this.ownsRepairMarker = false;
    this.namedInMarker = new Set();
  }

  protected publishSearchRepair(): Promise<boolean> {
    return this.sessionNamespace.writeExistingJson(SEARCH_REPAIR_INTENT, true);
  }

  protected clearSearchRepairIntent(): void {
    if (this.owedSearchRows.size > 0 || this.savingSearchRows.size > 0) {
      // A rebuild that ends during a turn may not have read its last save: the marker goes on with the owed names.
      this.ownsRepairMarker = true;
      this.settleOwedSearchRows();
      return;
    }
    try {
      unlinkSync(join(this.sessionsDir, SEARCH_REPAIR_INTENT));
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }

  // A failed rebuild must not leave a populated prefix that the next boot would trust.
  protected writeRebuiltSearchRows(files?: readonly string[]): number {
    return this.searchIndex.writeRebuiltSessions(() => this.sessionSearchInputs(files));
  }

  protected *sessionSearchInputs(files: readonly string[] = this.listSessionJsonlFiles().sort()): Iterable<IndexedSessionInput> {
    for (const file of files) {
      const sessionId = file.slice(0, -".jsonl".length);
      if (!isValidSessionId(sessionId)) continue;
      let metadata: SessionMetadata | null | undefined;
      try {
        metadata = this.readSessionMetadataForSearch(sessionId, true);
      } catch (error) {
        if (!(error instanceof SessionMetadataUnreadableError)) throw error;
        // One chat of unknown kind and project waits for its row; the others stay searchable.
        this.owedSearchRows.set(sessionId, undefined);
        continue;
      }
      // A missing sidecar must not turn a child transcript into a primary search hit.
      if (metadata?.sessionKind !== "subagent" && SESSION_ID_NAMESPACE_KINDS.some(kind => sessionId.startsWith(`${kind}-`))) continue;
      const input = this.sessionSearchInput(sessionId, metadata);
      if (input) yield input;
    }
  }

  // Rebuild the complete search projection after detach so retries repair partial metadata/index updates.
  protected repairAllSessionSearchRowsForProjectDetach(): void {
    this.lastProjection = undefined;
    try {
      this.markSearchRepair();
      this.searchIndex.discard();
      if (!this.searchIndex.open()) {
        throw new Error("search index could not be opened after reset");
      }

      this.writeRebuiltSearchRows();
      this.clearSearchRepairIntent();
    } catch (cause) {
      throw Object.assign(
        new Error("workspace session search index repair failed"),
        { code: "SESSION_SEARCH_INDEX_REPAIR_FAILED", cause },
      );
    } finally {
      this.searchIndex.close();
    }
  }

  // Boot integrity repair rebuilds missing or corrupt indexes from JSONL; search never scans as a fallback.
  async verifyOrRebuildSearchIndex(): Promise<void> {
    this.bootChecksIndex = true;
    this.closeSearchIndex();
    const rows = this.withOpenIndex(index => index.rowCount());
    // A save after an interrupted rebuild can populate an incomplete index.
    const pending = this.hasSearchRepairIntent();
    if (rows !== undefined && rows > 0) {
      const owed = pending ? this.readOwedMarker() : undefined;
      if (owed) {
        log.info("search index: bringing %d conversation(s) of an interrupted run up to date", owed.length);
        this.ownsRepairMarker = true;
        this.namedInMarker = new Set(owed);
        for (const id of owed) if (!this.owedSearchRows.has(id)) this.owedSearchRows.set(id, undefined);
        this.writeOwedSearchRows();
      }
      if (owed || !pending) {
        this.scheduleSearchReconciliation();
        return;
      }
    }
    const sessionFiles = this.listSessionJsonlFiles();
    if (rows !== undefined && this.reuseIndex) this.searchIndex.close();
    if (!pending && rows === 0 && !sessionFiles.length) return;
    log.info("search index rebuild starting (%d session file(s))", sessionFiles.length);
    this.markSearchRepair();
    // Keep reset and replacement in one synchronous operation so a save cannot
    // commit a new session between the directory listing and the bulk delete.
    this.searchIndex.discard();
    if (!this.searchIndex.open()) {
      log.warn("search index rebuild failed: could not reopen index after reset");
      return;
    }
    try {
      const rebuilt = this.writeRebuiltSearchRows(sessionFiles);
      this.clearSearchRepairIntent();
      log.info("search index rebuild complete (%d row(s))", rebuilt);
    } finally {
      this.searchIndex.close();
    }
  }

  private cancelReconciliation?: () => void;

  protected cancelSearchReconciliation(): void {
    this.cancelReconciliation?.();
    this.cancelReconciliation = undefined;
  }

  // A restored, older database can pass the ordinary boot check even when
  // there is no crash marker. Do not enumerate transcripts on the startup path.
  protected scheduleSearchReconciliation(): void {
    this.cancelSearchReconciliation();
    const controller = new AbortController();
    const idleMs = 15_000;
    let interruptions = 0;
    // Arm only after the previous pass settled, and always reacquire admission
    // and inventory. Keep neither transcript bytes nor a write grant between runs.
    const run = async () => {
      let delay = 0;
      try {
        if (await this.reconcileMissingSearchRows(controller.signal)) {
          interruptions = 0;
          delay = idleMs;
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof SearchReconciliationInterrupted && interruptions < 5) {
          delay = idleMs * 2 ** interruptions;
          interruptions++;
        } else log.debug("Deferred session index reconciliation stopped");
      }
      if (controller.signal.aborted) return;
      if (delay) timer = setTimeout(run, delay).unref();
      else this.cancelReconciliation = undefined;
    };
    let timer = setTimeout(run, idleMs).unref();
    this.cancelReconciliation = () => {
      clearTimeout(timer);
      controller.abort();
    };
  }

  protected reconcileMissingSearchRows(signal: AbortSignal): Promise<boolean> {
    return this.reconcileAdmittedRows(() => signal.throwIfAborted());
  }

  protected async reconcileAdmittedRows(assertLive: () => void, owner?: {
    page(afterRowId: string): Promise<unknown>;
    publish(rows: IndexedSessionInput[], validate: () => void): Promise<void>;
  }): Promise<boolean> {
    // The host never opens the index alongside an attached owner. Locally,
    // check both database and WAL across yields, including under the final
    // write lock. Opening a read connection can create an empty WAL.
    const generation = () => {
      const path = this.searchIndex.getDbPath();
      const db = regularTranscript(path);
      const wal = lstatSync(`${path}-wal`, { bigint: true, throwIfNoEntry: false });
      if (wal && (!wal.isFile() || wal.nlink !== 1n)) throw new Error("Invalid session index WAL");
      // Opening applies private mode bits again and can update ctime.
      return `${db.dev}:${db.ino}:${db.birthtimeNs}:${db.size}:${db.mtimeNs}|${wal?.size ? versionOf(wal) : ""}`;
    };
    assertLive();
    // A cached POSIX connection can still point to an unlinked predecessor.
    // Open against the observed path, and drop a handle if the pass loses it.
    if (!owner && this.reuseIndex) this.searchIndex.close();
    try {
      // Each successful publication changes the generation. Start a new
      // inventory for further rows, never retry a refused or interrupted one.
      for (let batch = 0; batch < 3; batch++) {
        const local = owner ? undefined : generation();
        const current = () => {
          assertLive();
          if (local !== undefined && local !== generation()) throw new SearchReconciliationInterrupted("Session index changed");
          if (this.hasSearchRepairIntent() || this.savingSearchRows.size || this.owedSearchRows.size) {
            throw new SearchReconciliationInterrupted("Session source changed");
          }
          if (realpathSync(this.sessionsDir) !== this.sessionDirectoryIdentity) throw new Error("Session source changed");
        };
        const ids = await missingSessionIds(this.sessionsDir, current, after => owner
          ? owner.page(after) : this.withOpenIndex(index => index.sessionIdsAfter(after)));
        const pending: Array<{ row: IndexedSessionInput; validate: () => void }> = [];
        let size = 0;
        let inspected = 0;
        for (const id of ids) {
          await yieldToHost();
          current();
          inspected++;
          let candidate: (typeof pending)[number] | undefined;
          try { candidate = this.missingSearchRow(id); }
          catch { continue; } // Never classify an unreadable source as unscoped.
          if (!candidate) continue;
          pending.push(candidate);
          size += candidate.row.content.length;
          if (pending.length === 128 || size >= 512 * 1024) break;
        }
        if (!pending.length) return false;
        const rows = pending.map(item => item.row);
        const validate = () => {
          current();
          for (const item of pending) item.validate();
        };
        current();
        if (owner) await owner.publish(rows, validate);
        else if (!this.withOpenIndex(index => {
          index.insertMissingSessions(rows, validate);
          return true;
        })) throw new Error("Session index unavailable");
        if (inspected === ids.size) return false;
      }
      return true;
    } catch (error) {
      if (!owner && this.reuseIndex) this.searchIndex.close();
      throw error;
    }
  }

  private missingSearchRow(sessionId: string) {
    const path = join(this.sessionsDir, `${sessionId}.jsonl`);
    const sidecar = join(this.sessionsDir, `${sessionId}.meta.json`);
    const journal = turnInflightPath(this.sessionsDir, sessionId);
    const source = regularTranscript(path);
    const metadataFile = lstatSync(sidecar, { bigint: true, throwIfNoEntry: false });
    if (metadataFile && (!metadataFile.isFile() || metadataFile.nlink !== 1n || metadataFile.size > 512n * 1024n)) return;
    const validate = () => {
      const meta = lstatSync(sidecar, { bigint: true, throwIfNoEntry: false });
      if (this.isTurnJournalLive(sessionId) || this.isSessionDeletionActive(sessionId)
        || this.isSessionDeletionPending?.(sessionId) || this.isIsolatedChild(sessionId)
        || lstatSync(journal, { throwIfNoEntry: false }) || lstatSync(this.deletionMarkerPath(sessionId), { throwIfNoEntry: false })
        || versionOf(regularTranscript(path)) !== versionOf(source)
        || (meta && versionOf(meta)) !== (metadataFile && versionOf(metadataFile))) throw new Error("Session source changed");
    };
    validate();
    const metadata = metadataFile ? this.normalizeSearchMetadata(parseCheckedSessionMetadata(readSearchSource(sidecar, metadataFile))) : null;
    if (metadata?.sessionKind !== "subagent" && SESSION_ID_NAMESPACE_KINDS.some(kind => sessionId.startsWith(`${kind}-`))) return;
    // History searches already stream uncovered sources. Avoid synchronous
    // multi-MiB parses and checkpoint recovery in a background maintenance job.
    const raw = source.size > 512n * 1024n || metadata?.checkpoints?.length ? undefined : readSearchSource(path, source);
    // Even a small file can contain hundreds of thousands of broken records.
    // Never decode or warn for each one on the foreground thread.
    const row: IndexedSessionInput | null = raw === undefined || hasExcessiveSearchRows(raw)
      ? { sessionId, unavailable: true, content: "", timestamp: "", sessionKind: metadata?.sessionKind ?? "main",
        routineId: metadata?.routineId, projectRoot: metadata?.projectRoot }
      : this.buildIndexInput(sessionId, this.decodeSession(sessionId, raw, () => metadata).messages, metadata);
    if (row) return { row, validate };
  }

  protected listSessionJsonlFiles(): string[] {
    return readdirIfPresent(this.sessionsDir).filter((file) => file.endsWith(".jsonl"));
  }

  // Store pre-compact snapshots in a separate directory so session listings cannot expose them as conversations.
  async saveCheckpointSnapshot(sessionId: string, compactNum: number, messages: unknown[]): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`saveCheckpointSnapshot: invalid sessionId "${sessionId}"`);
    }
    const sessionSnapshotDir = join(this.checkpointsDir, sessionId);
    ensureSessionDirectory(sessionSnapshotDir, { recursive: true });
    const targetPath = join(sessionSnapshotDir, `${compactNum}.jsonl`);
    await withFileLock(targetPath, async () => {
      if (isLargeSessionFile(targetPath)) throw new Error("Cannot replace a large session checkpoint");
      const publish = this.bindCheckpointSnapshot(sessionId, compactNum, targetPath);
      const prepared = await this.prepareSessionMessagesForDisk(sessionId, messages);
      const lines = prepared.messages.map((m) => JSON.stringify(m)).join("\n") + "\n";
      await publish(lines);
      const transcript = join(this.sessionsDir, `${sessionId}.jsonl`);
      const owned = this.ownedTranscript(transcript);
      if (owned && owned.size >= LARGE_SESSION_BYTES && this.continuesLargeTranscript(transcript, messages)) {
        owned.snapshot = compactNum;
      }
      // Release unpublished artifact pins only after durable checkpoint ownership commits.
      const unpublished = this.unpublishedOutputCaptures.get(sessionId);
      for (const id of prepared.keepCaptureIds) unpublished?.delete(id);
    }, { createTarget: false });
  }

  protected bindCheckpointSnapshot(_id: string, _number: number, path: string): (lines: string) => Promise<void> {
    return async lines => writeFileSync(path, lines, "utf-8");
  }

  loadCheckpointSnapshot(sessionId: string, compactNum: number): unknown[] | null {
    if (!isValidSessionId(sessionId)) return null;
    const snapshotPath = join(this.checkpointsDir, sessionId, `${compactNum}.jsonl`);
    if (isLargeSessionFile(snapshotPath)) throw new RangeError("Large checkpoint requires bounded replay");
    const raw = readUtf8FileIfPresent(snapshotPath);
    if (raw === null) return null;
    const messages: unknown[] = [];
    for (const line of parseJsonlLines(raw)) {
      try {
        messages.push(JSON.parse(line));
      } catch {
        log.warn({ sessionId, compactNum }, "skipping malformed checkpoint snapshot line");
      }
    }
    return messages.map((message) => this.normalizeStoredOutputCapture(sessionId, message));
  }

  private readScheduleRunRecords(path: string): ScheduleRunRecord[] | null {
    const records: ScheduleRunRecord[] = [];
    try {
      scanMatchingJsonlLines(path, SCHEDULE_RUN_MARKER, line => collectScheduleRun(line, records));
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
    return records;
  }

  listScheduleRunRecords(sessionId: string): ScheduleRunRecord[] {
    if (!isValidSessionId(sessionId)) return [];
    return this.readScheduleRunRecords(join(this.sessionsDir, `${sessionId}.jsonl`)) ?? [];
  }

  async listDisplayedScheduleRuns(sessionId: string): Promise<ScheduleRunRecord[]> {
    if (!this.isLargeSession(sessionId)) return this.listScheduleRunRecords(sessionId);
    const path = join(this.sessionsDir, `${sessionId}.jsonl`);
    const records: ScheduleRunRecord[] = [];
    await scanMatchingLinesForDisplay(path, SCHEDULE_RUN_MARKER, line => collectScheduleRun(line, records));
    return records;
  }

  async appendScheduleRunRecord(sessionId: string, title: string, run: RoutineRun): Promise<boolean> {
    if (!isValidSessionId(sessionId)) throw new Error("Invalid schedule record session");
    if (!isValidStoredRun(run, run.routineId)) throw new Error("Invalid schedule run transcript record");
    const path = join(this.sessionsDir, `${sessionId}.jsonl`);
    return withFileLock(path, async () => {
      const expected = fileVersion(path);
      const records = this.readScheduleRunRecords(path);
      if (!records) return false;
      const id = scheduleRunKey(run.routineId, run.firedAt);
      if (records.some((row) => row.id === id)) return false;
      const record: ScheduleRunRecord = { kind: "schedule-run", id, title, recordedAt: Date.now(), run };
      // A schedule adds no model row IDs. Carry only the previous writer across
      // this exact append, even when the schedule itself crosses the threshold.
      const state = transcriptWriteStates.get(path);
      let version: string | undefined;
      const after = await this.appendTranscriptRows(sessionId, path, [record], expected, {
        existingOnly: true,
        observe: state?.version ? ({ before, after }) => {
          if (state.version === versionOf(before)) version = versionOf(after);
        } : undefined,
      });
      if (!after) throw new Error("Schedule append exceeds the row limit");
      if (state && transcriptWriteStates.get(path) === state) {
        if (version && version === fileVersion(path)) transcriptWriteStates.set(path, { ...state, ...after, version });
        else transcriptWriteStates.delete(path);
      }
      return true;
    }, { createTarget: false });
  }

  isLargeSession(sessionId: string): boolean {
    return isValidSessionId(sessionId) && isLargeSessionFile(join(this.sessionsDir, `${sessionId}.jsonl`));
  }

  // A previous attempt can have durably archived the source but stopped before
  // publishing its metadata. Never reuse that number for a later compaction.
  latestSnapshotNumber(sessionId: string): number {
    if (!isValidSessionId(sessionId)) throw new TypeError("Invalid session id");
    let latest = 0;
    for (const entry of readdirIfPresent(join(this.checkpointsDir, sessionId))) {
      const match = /^(\d+)\.jsonl$/.exec(entry);
      if (match) latest = Math.max(latest, Number(match[1]));
    }
    if (!Number.isSafeInteger(latest + 1)) throw new Error("Invalid session snapshot number");
    return latest;
  }

  archivedHistoryCheckpoint(sessionId: string) {
    if (!isValidSessionId(sessionId) || this.unavailableArchives.has(sessionId)) return;
    const metadata = metadataIfReadable(this.readSessionMetadataStrict(sessionId));
    const last = metadata?.checkpoints?.at(-1);
    const pending = pendingArchiveLink(this.checkpointsDir, sessionId, join(this.sessionsDir, `${sessionId}.jsonl`), last?.compactNum ?? 0);
    if (pending) return pending;
    if (last?.archivedHistory && last.compactNum !== undefined && Number.isSafeInteger(last.compactNum)) {
      return { compactNum: last.compactNum, archivedHistory: last.archivedHistory };
    }
  }

  archivedHistoryBefore(sessionId: string, first: unknown) {
    if (!isValidSessionId(sessionId) || !isCompactBoundaryRecord(first)) return;
    const archive = this.archivedHistoryCheckpoint(sessionId)?.archivedHistory;
    if (archive && Number.isSafeInteger(archive.end) && archive.end > 0) {
      return historyCursor(archive.source, archive.end);
    }
  }

  loadHistoryPage(sessionId: string, before?: string) {
    if (this.isIsolatedChild(sessionId)) throw new Error("Isolated child session");
    if (!isValidSessionId(sessionId)) throw new TypeError("Invalid session id");
    let path = join(this.sessionsDir, `${sessionId}.jsonl`);
    let archive: ArchivedHistory | undefined;
    if (before !== undefined && !isLargeSessionFile(path)) {
      const checkpoint = this.archivedHistoryCheckpoint(sessionId);
      if (!checkpoint?.archivedHistory || !Number.isSafeInteger(checkpoint.compactNum) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
        throw new Error("Stale history page");
      }
      path = join(this.checkpointsDir, sessionId, `${checkpoint.compactNum}.jsonl`);
      archive = checkpoint.archivedHistory;
    }
    const page = readSessionHistoryPage(path, sessionId, before, stampLargeRowId, archive);
    if (!page) return;
    return { ...page, messages: orderToolResultRows(page.messages).map(message => this.normalizeStoredOutputCapture(sessionId, message)) };
  }

  // Resolve interrupted handoffs before serving history or reconciling deletions.
  async recoverArchiveTransfers(): Promise<void> {
    let names: string[];
    try {
      if (!lstatSync(this.checkpointsDir, { throwIfNoEntry: false })?.isDirectory()) return;
      names = readdirIfPresent(this.checkpointsDir);
    } catch (error) {
      log.warn({ error: errorMessage(error) }, "Session archive directory unavailable");
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".transfer")) continue;
      const id = name.slice(0, -".transfer".length);
      if (!isValidSessionId(id)) continue;
      try {
        await recoverArchiveTransfer(this.aveDir, this.checkpointsDir, id, this.checkpointRetirement(id, true));
        this.unavailableArchives.delete(id);
      } catch (error) {
        this.unavailableArchives.add(id);
        log.warn({ sessionId: id, error: errorMessage(error) }, "Could not verify interrupted session archive");
      }
    }
  }

  protected checkpointRetirement(_id: string, _recovering = false): CheckpointRetirement | undefined {
    return undefined;
  }

  // Capture a version, never a renderer page. Selecting a conversation must not
  // summarize it, create a journal or expose a partial history to a provider.
  largeResumeSource(sessionId: string) {
    if (this.isIsolatedChild(sessionId)) return;
    if (!this.isLargeSession(sessionId)) return;
    const path = join(this.sessionsDir, `${sessionId}.jsonl`);
    if (transcriptWriteStates.get(path)?.writer === this.writer) transcriptWriteStates.delete(path);
    const sidecar = turnInflightPath(this.sessionsDir, sessionId);
    let version = regularTranscript(path);
    const journal = fileVersion(sidecar);
    const validate = (linked?: BigIntStats) => {
      this.assertSessionWritable(sessionId);
      if (realpathSync(this.sessionsDir) !== this.sessionDirectoryIdentity || this.isSessionDeletionPending?.(sessionId)
        || this.isTurnJournalLive(sessionId) || fileVersion(sidecar) !== journal
        || versionOf(linked ? lstatSync(path, { bigint: true }) : regularTranscript(path)) !== versionOf(linked ?? version)) {
        throw new Error("Large session changed. Reopen it before sending.");
      }
    };
    return async (signal: AbortSignal, preview?: (message: unknown, length: number) => boolean) => {
      validate();
      if (journal && (regularTranscript(sidecar).size > 32n * 1024n * 1024n || !parseTurnInflightRecord(readFileSync(sidecar, "utf8")))) {
        throw new Error("Invalid large session journal");
      }
      const normalize = ({ row, start }: { row: unknown; start: number }) =>
        this.normalizeStoredOutputCapture(sessionId, stampLargeRowId(sessionId, start, row));
      // Only retain offsets for the recent user turns that can survive a new summary.
      const recent = new Map<string, number>();
      const remember = (item: { row: unknown; start: number }) => {
        const message = normalize(item);
        if (isRenderableUserRecord(message) && isRecord(message.meta) && typeof message.meta.messageId === "string") {
          recent.set(message.meta.messageId, item.start);
          if (recent.size > 8) {
            const oldest = recent.keys().next();
            if (!oldest.done) recent.delete(oldest.value);
          }
        }
        return message;
      };
      const { tail, source, schedules, count, recentTurnStarts, digest } = await inspectLargeTranscript(
        path, version, signal, !preview || journal ? undefined : (row, start, length) => {
          // Artifact references depend on mutable files. Resolve those on verified replay.
          if (isRecord(row) && isRecord(row.meta) && row.meta.outputArtifact !== undefined) return false;
          return preview(remember({ row, start }), length);
        },
      );
      validate();
      if (journal && !tail) throw new Error("Recover interrupted history before summarizing this conversation");
      const stored = tail?.map(normalize);
      const messages = stored && orderToolResultRows(this.recoverOrphanedTurn(sessionId, stored) ?? stored);
      const replay = async (visit: (message: unknown) => void) => {
        validate();
        recent.clear();
        await source(item => visit(remember(item)));
        validate();
      };
      const commit = async (rows: unknown[], boundary: Checkpoint) => {
        await withFileLock(path, async () => {
          signal.throwIfAborted();
          validate();
          const first = rows[1];
          const firstId = isRecord(first) && isRecord(first.meta) ? first.meta.messageId : undefined;
          const end = tail?.[0]?.start ?? (typeof firstId === "string" ? recent.get(firstId) : undefined);
          let pending: (() => Promise<void>) | undefined;
          let deferred: (() => Promise<void>) | undefined;
          const archive = await archiveAndPublish({
            home: this.aveDir, root: this.checkpointsDir, id: sessionId, path, version, digest,
            prepare: this.checkpointRetirement(sessionId),
            onPending: retire => { pending = retire; },
            number: boundary.compactNum, end, first: rows[0], schedules,
            validate: linked => { validate(linked); signal.throwIfAborted(); },
            publish: archiveNumber => this.saveSessionLocked(sessionId, path, rows, schedules, "before-journal", archiveNumber),
            onRollback: restored => { version = restored; },
            warn: (error, retry) => {
              deferred = retry;
              log.warn({ sessionId, error: errorMessage(error) }, "Session archive committed with deferred cleanup");
            },
          });
          if (archive) boundary.archivedHistory = archive;
          // Once the transcript is published it must never be replayed. Retain the
          // verified link across crashes or metadata errors until metadata is durable.
          try {
            await this.updateSessionMetadata(sessionId, metadata => ({
              ...this.appendCheckpoint(metadata ?? {}, boundary), summaryPreamble: boundary.summary ?? undefined,
            }), { hint: "before-journal" });
            if (boundary.archivedHistory) await pending?.();
            await deferred?.();
          } catch (error) {
            log.warn({ sessionId, error: errorMessage(error) }, "Large session checkpoint finalization failed");
          }
        }, { createTarget: false });
      };
      return { messages, replay, count, commit, schedules, recentTurnStarts };
    };
  }

  loadSession(sessionId: string): unknown[] | null {
    if (this.isIsolatedChild(sessionId)) return null;
    return this.loadSessionWithSource(sessionId)?.messages ?? null;
  }

  async loadChildForResume(sessionId: string, metadata: SessionMetadata): Promise<unknown[] | null> {
    if (!isValidSessionId(sessionId) || this.isIsolatedChild(sessionId)) return null;
    if (this.isLargeSession(sessionId)) throw new RangeError("Large session requires paged history or verified resume");
    let bytes: Buffer;
    try {
      bytes = await readFile(join(this.sessionsDir, `${sessionId}.jsonl`));
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
    const messages: unknown[] = [];
    if (readChildTranscript(bytes, messages).torn) await this.keepDamagedOriginal(sessionId, bytes);
    return this.recoverSessionRows(sessionId, messages, () => metadata).messages;
  }

  loadSessionForUsage(sessionId: string, previousVersion?: string):
    "unchanged" | { messages: unknown[]; version?: string } | null | ReturnType<typeof readLargeUsage> {
    if (!isValidSessionId(sessionId) || this.isIsolatedChild(sessionId)) return null;
    // Bind the version to the bytes we read even if the path changes targets and back.
    let fd: number;
    try {
      fd = openSync(join(this.sessionsDir, `${sessionId}.jsonl`), "r");
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
    try {
      const version = this.isTurnJournalLive(sessionId)
        ? undefined : usageVersion(fd, turnInflightPath(this.sessionsDir, sessionId));
      if (version && version === previousVersion) return "unchanged";
      const file = fstatSync(fd, { bigint: true });
      if (file.size >= LARGE_SESSION_BYTES) {
        return readLargeUsage(join(this.sessionsDir, `${sessionId}.jsonl`), file, version);
      }
      const loaded = this.decodeSession(sessionId, readFileSync(fd, "utf-8"));
      // Only a user row in the transcript itself rules out checkpoint recovery on future reads.
      if (version && loaded.transcriptOnly && loaded.messages.some(isRenderableUserRecord) && version === usageVersion(fd)) {
        return { messages: loaded.messages, version };
      }
      return { messages: loaded.messages };
    } finally {
      closeSync(fd);
    }
  }

  private loadSessionWithSource(sessionId: string, readMetadata?: MetadataReader): { messages: unknown[]; transcriptOnly: boolean } | null {
    if (!isValidSessionId(sessionId)) return null;
    if (this.isLargeSession(sessionId)) throw new RangeError("Large session requires paged history or verified resume");
    const raw = readUtf8FileIfPresent(join(this.sessionsDir, `${sessionId}.jsonl`));
    return raw === null ? null : this.decodeSession(sessionId, raw, readMetadata);
  }

  private decodeSession(sessionId: string, raw: string, readMetadata?: MetadataReader) {
    const messages: unknown[] = [];
    const child = sessionId.startsWith("sub-");
    for (const line of parseJsonlLines(raw)) {
      try {
        const row: unknown = JSON.parse(line);
        if (isScheduleRunRecord(row)) continue;
        if (child || isTranscriptMessage(row)) messages.push(row);
        else log.warn({ sessionId }, "skipping invalid session message");
      } catch {
        log.warn({ sessionId }, "skipping malformed session line");
      }
    }
    return this.recoverSessionRows(sessionId, messages, readMetadata);
  }

  private recoverSessionRows(sessionId: string, messages: unknown[], readMetadata?: MetadataReader) {
    const journal = this.recoverOrphanedTurn(sessionId, messages);
    const checkpoint = this.recoverLatestCheckpointUserIfMissing(sessionId, journal ?? messages, readMetadata);
    return {
      messages: stampLegacyRowIds(sessionId, orderToolResultRows(checkpoint ?? journal ?? messages)
        .map((message) => this.normalizeStoredOutputCapture(sessionId, message))),
      transcriptOnly: journal === null && checkpoint === null,
    };
  }

  private recoverLatestCheckpointUserIfMissing(sessionId: string, messages: unknown[], readMetadata?: MetadataReader): unknown[] | null {
    if (messages.some(isRenderableUserRecord)) return null;
    const metadata = readMetadata ? readMetadata(sessionId) : this.metadataForLists(sessionId);
    const checkpoints = metadata?.checkpoints ?? [];
    const latestCompactNum = checkpoints
      .map((checkpoint) => checkpoint.compactNum)
      .filter((compactNum): compactNum is number =>
        typeof compactNum === "number" && Number.isInteger(compactNum) && compactNum >= 0,
      )
      .sort((a, b) => b - a)[0];
    if (latestCompactNum === undefined) return null;

    const snapshot = this.loadCheckpointSnapshot(sessionId, latestCompactNum);
    if (!snapshot) return null;
    const latestUser = findLatestRenderableUserRecord(snapshot);
    if (!latestUser) return null;

    const firstNonBoundaryIndex = messages.findIndex((message) => !isCompactBoundaryRecord(message));
    const insertAt = firstNonBoundaryIndex < 0 ? messages.length : firstNonBoundaryIndex;
    return [
      ...messages.slice(0, insertAt),
      latestUser,
      ...messages.slice(insertAt),
    ];
  }

  /** Hydrate only validated child result stubs through the display reader's bounded file access. */
  childDisplayMessage(sessionId: string, message: unknown, read: (path: string) => string | null) {
    if (!isToolResultRecord(message) || !isToolResultStubContent(message.content)) return { message, hydrated: false };
    const meta = isRecord(message.meta) ? message.meta : {};
    const artifact = meta.outputArtifact !== undefined || normalizeArtifactUnavailable(meta.artifactUnavailable)
      ? null : this.loadToolResultArtifact(sessionId, message.toolUseId, read);
    return {
      message: { ...message, content: artifact?.content ?? "", toolName: artifact?.toolName ?? message.toolName },
      hydrated: !!artifact,
    };
  }

  loadToolResultArtifact(sessionId: string, toolUseId: string, read = readUtf8FileIfPresent): ToolResultArtifact | null {
    if (!isValidSessionId(sessionId) || typeof toolUseId !== "string" || toolUseId.length === 0) {
      return null;
    }
    const paths = this.toolResultArtifactPaths(sessionId, toolUseId);
    try {
      const rawMeta = read(paths.metaPath);
      if (rawMeta === null) return null;
      const meta = JSON.parse(rawMeta) as Record<string, unknown>;
      if (meta.toolUseId !== toolUseId) return null;
      const truncated = normalizeTruncatedInfo(meta.truncated);
      const sha256 = typeof meta.sha256 === "string" ? meta.sha256 : "";
      if (!truncated || !/^[0-9a-f]{64}$/u.test(sha256)) return null;
      let content = read(paths.contentPath);
      if (content === null || sha256Text(content) !== sha256) {
        // A terminated owner may have committed metadata before the final
        // rename. Only accept a matching, session-local digest.
        content = read(`${paths.contentPath}.${sha256}.pending`);
        if (content === null || sha256Text(content) !== sha256) return null;
      }
      return {
        toolUseId,
        ...(typeof meta.toolName === "string" ? { toolName: meta.toolName } : {}),
        content,
        truncated,
        sha256,
        createdAt: typeof meta.createdAt === "string" ? meta.createdAt : new Date(0).toISOString(),
      };
    } catch (err) {
      log.warn(`loadToolResultArtifact failed for ${sessionId}/${toolUseId}: %s`, (err as Error).message);
      return null;
    }
  }

  startToolOutputCapture(sessionId: string, toolUseId: string): ToolOutputCapture {
    if (!isValidSessionId(sessionId)) throw new TypeError("tool-output-session-id-invalid");
    const capture = this.toolOutputArtifacts.start(sessionId, toolUseId, () => {
      if (this.isLargeSession(sessionId)) return;
      const checkpoints = this.checkpointReferences(sessionId);
      if (!checkpoints) return;
      const transcript = this.readArtifactReferences(join(this.sessionsDir, `${sessionId}.jsonl`));
      this.cleanupToolOutputArtifacts(sessionId, transcript.captureIds, checkpoints.captureIds);
    });
    // Pin before finish publishes or releases its reservation; waiting first permits pruning in the microtask gap.
    let pending = this.unpublishedOutputCaptures.get(sessionId);
    if (!pending) {
      pending = new Set();
      this.unpublishedOutputCaptures.set(sessionId, pending);
    }
    pending.add(capture.captureId);
    return {
      captureId: capture.captureId,
      abandon: () => { pending.delete(capture.captureId); },
      read: (info) => info.captureId === capture.captureId ? this.toolOutputArtifacts.read(sessionId, toolUseId, info) : null,
      append: (chunk) => capture.append(chunk),
      waitForDrain: () => capture.waitForDrain(),
      finish: async (interrupted, sourceTruncated) => {
        const info = await (sourceTruncated ? capture.finish(interrupted, true) : capture.finish(interrupted));
        if (info.status === "unavailable") pending.delete(capture.captureId);
        return info;
      },
    };
  }

  normalizeStoredOutputCapture(sessionId: string, message: unknown): unknown {
    return normalizeCapture(this.toolOutputArtifacts, sessionId, message);
  }

  loadToolOutputArtifact(sessionId: string, toolUseId: string, info: ToolOutputArtifactInfo): string | null {
    return this.toolOutputArtifacts.read(sessionId, toolUseId, info);
  }

  rehydrateToolResultArtifacts(sessionId: string, messages: unknown[]): unknown[] {
    if (!isValidSessionId(sessionId)) return messages;
	    let changed = false;
	    const hydrated = messages.map((rawMessage) => {
          const message = this.normalizeStoredOutputCapture(sessionId, rawMessage);
          if (message !== rawMessage) changed = true;
	      if (!isToolResultRecord(message) || !isToolResultStubContent(message.content)) {
	        return message;
	      }
	      const meta = isRecord(message.meta) ? message.meta : {};
	      if (meta.outputArtifact !== undefined || normalizeArtifactUnavailable(meta.artifactUnavailable)) return message;
	      const artifact = this.loadToolResultArtifact(sessionId, message.toolUseId);
	      if (!artifact) return message;
	      const { serializedStub: _serializedStub, ...restMeta } = meta;
      changed = true;
      return {
        ...message,
        toolName: artifact.toolName ?? message.toolName,
        content: artifact.content,
        meta: {
          ...restMeta,
          truncated: artifact.truncated,
        },
      };
    });
    return changed ? hydrated : messages;
  }

  /** Before compaction drops the first request from the transcript, store the title that request gave an untitled conversation, so
   * its name does not move to a later message at each compaction. A stored or sub-agent title already names it and is kept. */
  async keepTranscriptTitle(sessionId: string, messagesBefore: readonly unknown[]): Promise<void> {
    if (isSuggestionsSession(sessionId)) return;
    const existing = metadataIfReadable(this.readSessionMetadataStrict(sessionId));
    if (existing?.title || existing?.subAgentTitle) return;
    const title = transcriptConversationTitle(messagesBefore, t);
    if (title) await this.updateSessionMetadata(sessionId, current =>
      current?.title || current?.subAgentTitle ? undefined : { ...current, title });
  }

  // Read-modify-write row fields so whole-sidecar persistence preserves unrelated metadata.
  async updateSessionRowFields(
    sessionId: string,
    fields: { title?: string; archivedAt?: string | null; unreadSince?: string | null },
  ): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`updateSessionRowFields: invalid sessionId "${sessionId}"`);
    }
    const { title, archivedAt, unreadSince } = fields;
    await this.updateSessionMetadata(sessionId, current => {
      const next: SessionMetadata = { ...current };
      if (title !== undefined) next.title = title;
      if (archivedAt === null) delete next.archivedAt;
      else if (archivedAt !== undefined) next.archivedAt = archivedAt;
      if (unreadSince === null) delete next.unreadSince;
      else if (unreadSince !== undefined) next.unreadSince = unreadSince;
      return next;
    });
  }

  // Task-list updates preserve unrelated metadata; an empty list removes the field.
  async saveSessionTasks(sessionId: string, tasks: SessionTaskItem[]): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`saveSessionTasks: invalid sessionId "${sessionId}"`);
    }
    const snapshot = tasks.length ? tasks.map(item => ({ ...item })) : undefined;
    await this.updateSessionMetadata(sessionId, current => ({ ...current, tasks: snapshot }));
  }

  // Goal updates preserve unrelated metadata; null removes the goal without a tombstone.
  async saveSessionGoal(sessionId: string, goal: SessionGoal | null): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`saveSessionGoal: invalid sessionId "${sessionId}"`);
    }
    const snapshot = goal ? { ...goal } : undefined;
    await this.updateSessionMetadata(sessionId, current => ({ ...current, goal: snapshot }));
  }

  private prepareMetadata(metadata: SessionMetadata): SessionMetadata {
    let safe: SessionMetadata = metadata.summaryPreamble !== undefined &&
      metadata.summaryPreamble.length > MAX_SUMMARY_PREAMBLE_CHARS
      ? { ...metadata, summaryPreamble: metadata.summaryPreamble.slice(0, MAX_SUMMARY_PREAMBLE_CHARS) }
      : metadata;
    safe = {
      ...safe,
      sessionKind: normalizeSessionKind(safe.sessionKind),
      projectRoot: normalizeMetadataString(safe.projectRoot, MAX_PROJECT_ROOT_CHARS),
      projectName: normalizeMetadataString(safe.projectName, MAX_PROJECT_NAME_CHARS),
      subAgentSuspensionPrompt: normalizeMetadataString(
        safe.subAgentSuspensionPrompt,
        MAX_SUMMARY_PREAMBLE_CHARS,
      ),
    };
    // Older description choices accepted an implicit main kind. Result reads require an explicit main session.
    const helpKind = safe.toolHelp === "standard" || safe.toolHelp === "compact" ? safe.sessionKind : metadata.sessionKind;
    if (helpKind !== "main" || !isSessionToolHelp(safe.toolHelp)) delete safe.toolHelp;
    const hasA2AWireHandlerId = safe.a2aWireHandlerId !== undefined;
    const hasA2AWireInternalOrigin = safe.a2aWireInternalOrigin !== undefined;
    const detachedTerminalState = asTerminalA2ATaskState(safe.subAgentTaskState);
    const isDetachedA2AWireTask = safe.projectRoot === undefined
      && detachedTerminalState !== undefined
      && safe.subAgentSuspensionReason === undefined
      && safe.subAgentSuspensionPrompt === undefined;
    if (hasA2AWireHandlerId || hasA2AWireInternalOrigin) {
      if (
        !isValidA2AWireHandlerId(safe.a2aWireHandlerId)
        || !isValidA2AWireMetadataId(safe.a2aWireInternalOrigin)
        || safe.a2aWireInternalOrigin !== safe.originSessionId
        || (safe.projectRoot === undefined && !isDetachedA2AWireTask)
        || !Array.isArray(safe.sourceTools)
        || !safe.sourceTools.every((tool) =>
          typeof tool === "string" && tool.length > 0 && tool.length <= 256)
      ) {
        throw new Error(
          "saveSessionMetadata: invalid A2A wire binding metadata (a2a-wire-binding-invalid)",
        );
      }
    }
    if (safe.title !== undefined && safe.title.length > MAX_SESSION_TITLE_CHARS) {
      safe = { ...safe, title: safe.title.slice(0, MAX_SESSION_TITLE_CHARS) };
    }
    return safe;
  }

  // Use replacement for new sessions. Existing sessions need an edit of the
  // latest sidecar, including changes from a different window or process.
  async saveSessionMetadata(sessionId: string, metadata: SessionMetadata, hint?: "before-journal"): Promise<void> {
    if (!isValidSessionId(sessionId)) throw new Error(`saveSessionMetadata: invalid sessionId "${sessionId}"`);
    const safe = this.prepareMetadata(metadata);
    return this.writeMetadata(sessionId, safe, safe.projectRoot, hint);
  }

  /** The synchronous edit runs once under the metadata lock. Return undefined
   * to leave the file untouched. Supply projectRoot when adding a binding. */
  async updateSessionMetadata(
    sessionId: string,
    edit: (current: SessionMetadata | null) => SessionMetadata | undefined,
    options: { projectRoot?: string; hint?: "before-journal" } = {},
  ): Promise<void> {
    if (!isValidSessionId(sessionId)) throw new Error(`updateSessionMetadata: invalid sessionId "${sessionId}"`);
    return this.writeMetadata(sessionId, edit, options.projectRoot, options.hint);
  }

  /** For a chat the person opens: keeps a copy of its damaged record and puts a plain one in its place, so that the chat works again.
   * Returns where the copy is, or undefined when the record is not damaged any more. Throws, with the record untouched, without a copy. */
  async replaceDamagedMetadata(sessionId: string): Promise<string | undefined> {
    // A helper's record also says who owns it. Only its own store decides about that.
    if (SESSION_ID_NAMESPACE_KINDS.some(kind => sessionId.startsWith(`${kind}-`))) throw new SessionMetadataUnreadableError(true);
    let copy: string | undefined;
    try {
      await this.writeMetadata(sessionId, () => copy === undefined ? undefined : { sessionKind: "main" }, undefined, undefined,
        async (targetPath) => {
          // The chat's own folder goes with the chat when it is deleted.
          const first = join(this.sessionsDir, sessionId, "record.damaged.bak");
          const publish = this.bindSessionRecovery(sessionId, "metadata");
          copy = await preserveRecoveryCopy(first, await readFile(targetPath), target =>
            preparePrivateFileDirectory(target, () => this.assertSessionWritable(sessionId)), undefined, publish) ?? first;
        });
    } catch (error) {
      log.warn({ sessionId, error }, "Damaged session record was not replaced");
      throw new SessionMetadataUnreadableError();
    }
    return copy;
  }

  private async writeMetadata(
    sessionId: string,
    change: SessionMetadata | ((current: SessionMetadata | null) => SessionMetadata | undefined),
    projectRoot?: string,
    hint?: "before-journal",
    keepDamaged?: (targetPath: string) => Promise<void>,
  ): Promise<void> {
    const targetPath = join(this.sessionsDir, `${sessionId}.meta.json`);
    // Detach followed by re-add must still invalidate a binding requested before the lock.
    const requestedKey = projectRootKey(normalizeMetadataString(projectRoot, MAX_PROJECT_ROOT_CHARS));
    const requestedGeneration = requestedKey ? this.projectRootGeneration(requestedKey) : undefined;
    const owner = this.bindMetadataOwner();
    const save = () => withFileLock(this.sessionMetadataLockPath(sessionId), async () => {
      owner?.verify();
      this.assertSessionWritable(sessionId);
      let safe: SessionMetadata;
      const source = typeof change === "function" ? fileVersion(targetPath) : undefined;
      // Even fresh-id creation must not replace an unreadable sidecar.
      const damaged = keepDamaged && unreadableCode(this.readSessionMetadataStrict(sessionId)) === SESSION_DAMAGED;
      if (damaged) await keepDamaged(targetPath);
      const raw = damaged ? null : this.readMetadataObject(targetPath);
      if (typeof change === "function") {
        const current = raw === null ? null : normalizeSessionMetadata(raw);
        // Keep fields written by newer clients opaque. toolHelp is a known,
        // conditional field and must pass normalization even when omitted.
        const extra = raw && current && Object.fromEntries(Object.entries(raw)
          .filter(([key]) => key !== "toolHelp" && !Object.hasOwn(current, key)));
        const next = change(current);
        if (next === undefined) return;
        safe = this.prepareMetadata({ ...extra, ...next });
      } else {
        safe = change;
      }
      const guardedProjectKey = projectRootKey(safe.projectRoot);
      const capturedRootGeneration = guardedProjectKey === requestedKey ? requestedGeneration
        : guardedProjectKey ? this.projectRootGeneration(guardedProjectKey) : undefined;
      await this.mutateSessionSearchSource(sessionId, async () => {
        // Detach can start while a locked rename yields, even before this sidecar exists.
        // If the generation moves, restage once with the original generation and detach.
        for (;;) {
          const sessionTombstones = this.detachedProjectRootsBySession.get(sessionId);
          const rootIsDetached = Boolean(
            guardedProjectKey && this.detachedProjectRoots.has(guardedProjectKey),
          );
          const sessionWasDetached = Boolean(
            guardedProjectKey && sessionTombstones?.has(guardedProjectKey),
          );
          const rootGenerationChanged = Boolean(
            guardedProjectKey
            && capturedRootGeneration !== this.projectRootGeneration(guardedProjectKey),
          );
          const shouldDetachProject = Boolean(
            guardedProjectKey
            && (rootIsDetached || sessionWasDetached || rootGenerationChanged),
          );
          if (shouldDetachProject && guardedProjectKey) {
            // Writers arriving during removal remain detached after re-add; generation checks cover the ABA window.
            if (!sessionWasDetached) {
              const nextTombstones = sessionTombstones ?? new Set<string>();
              nextTombstones.add(guardedProjectKey);
              this.detachedProjectRootsBySession.set(sessionId, nextTombstones);
            }
          }
          const terminalTombstone = this.detachedWireTerminalTombstones.get(sessionId);
          if (terminalTombstone) {
            safe = applyDetachedWireTerminalTombstone(safe, terminalTombstone);
          } else if (shouldDetachProject) {
            safe = detachProjectBinding(safe);
            this.rememberDetachedWireTerminal(sessionId, safe);
          }
          const committed = await this.replaceSessionFile(targetPath, JSON.stringify(safe, null, 2), {
            metadataId: sessionId,
            version: source,
            expectMissing: typeof change === "function" && source === undefined,
            canCommit: () => shouldDetachProject || !guardedProjectKey
              || capturedRootGeneration === this.projectRootGeneration(guardedProjectKey),
          });
          if (committed) break;
        }
        this.notePaneSession(sessionId, safe);
      }, hint);
    });
    if (!owner) return save();
    // Keep later saves of this sidecar behind the interrupted save without
    // locking other windows out of unrelated sessions during recovery.
    return withInProcessFileQueue(targetPath, async () => {
      // An edit re-reads under lock. Only a replacement depends on the old identity.
      await owner.ready(typeof change === "function" ? [] : [{ targetPath }]);
      return save();
    });
  }

  protected bindMetadataOwner(): {
    ready(targets: readonly { targetPath: string }[]): Promise<void>;
    verify(): void;
  } | undefined {
    return undefined;
  }

  protected withSearchSourceChange(write: () => Promise<void>): Promise<void> {
    return write();
  }

  protected async mutateSessionSearchSource(sessionId: string, write: () => Promise<void>, _hint?: "before-journal"): Promise<void> {
    // The save before a journal comes from a conversation without rows yet, so there is nothing worth putting off.
    if (this.isTurnJournalLive(sessionId) && await this.indexAfterTurn(sessionId, write)) return;
    await write();
    this.indexSessionForSearch(sessionId);
  }

  // Re-add permits new bindings but keeps old session tombstones; it does not reassign detached chats.
  allowProjectRoot(projectRoot: string): void {
    const key = projectRootKey(projectRoot);
    if (!key) return;
    this.bumpProjectRootGeneration(key);
    this.detachedProjectRoots.delete(key);
  }

  // Detach project metadata without deleting transcripts; re-read under locks for idempotent concurrent cleanup.
  protected sessionMetadataTargets(): Array<{ sessionId: string; targetPath: string }> {
    return readdirIfPresent(this.sessionsDir)
      .filter((file) => file.endsWith(".meta.json"))
      .map((file) => ({
        sessionId: file.slice(0, -".meta.json".length),
        targetPath: join(this.sessionsDir, file),
      }))
      .filter(({ sessionId }) => isValidSessionId(sessionId))
      .sort((a, b) => a.targetPath.localeCompare(b.targetPath));
  }

  // Only the dedicated helper store can isolate an unreadable local child.
  // Never infer a parent, an A2A identity or a project from a broken sidecar.
  private isolationPath(id: string): string | undefined {
    if (this.childStore && isValidSessionId(id) && id.startsWith("sub-")) {
      return join(this.sessionsDir, `${id}.detached-unreadable`);
    }
  }

  protected isIsolatedChild(id: string): boolean {
    const path = this.isolationPath(id);
    return path !== undefined && !!lstatSync(path, { throwIfNoEntry: false });
  }

  private readForDetach(sessionId: string, targetPath: string, preview: boolean) {
    const marker = this.isolationPath(sessionId);
    const prior = marker && lstatSync(marker, { throwIfNoEntry: false });
    if (prior) {
      if (!prior.isFile() || prior.nlink !== 1 || prior.size !== 0 || (process.getuid && prior.uid !== process.getuid())) {
        throw new Error("Invalid helper isolation marker");
      }
      if (!preview) syncDirectorySync(this.sessionsDir);
    }
    const before = marker ? lstatSync(targetPath, { bigint: true, throwIfNoEntry: false }) : undefined;
    try {
      return this.readMetadataObject(targetPath);
    } catch (error) {
      if (!marker || !(error instanceof SessionMetadataCorruptError) || !error.malformedJson
        || !before?.isFile() || before.nlink !== 1n || versionOf(before) !== fileVersion(targetPath)
        || realpathSync(this.sessionsDir) !== this.sessionDirectoryIdentity) throw error;
      // Flush a denial before committing any detach. Even a later restoration
      // of the old metadata must not revive the child's former authority.
      if (!preview && !prior) {
        writeFileSync(marker, "", { flag: "wx", mode: 0o600, flush: true });
        syncDirectorySync(this.sessionsDir);
        if (versionOf(before) !== fileVersion(targetPath)) throw new Error("Child metadata changed during detach");
      }
      log.warn({ sessionId, preview }, "Unreadable helper metadata: %s.meta.json", sessionId);
      return null;
    }
  }

  countSessionsInProject(projectRoot: string): number {
    if (!projectRootKey(projectRoot)) return 0;
    let count = 0;
    for (const { sessionId, targetPath } of this.sessionMetadataTargets()) {
      try {
        const parsed = this.readForDetach(sessionId, targetPath, true);
        if (parsed && (this.isIsolatedChild(sessionId) || sessionMetadataInProject(parsed, projectRoot))) count += 1;
      } catch (error) {
        log.warn({ sessionId }, "Could not read workspace metadata");
        throw Object.assign(new Error("workspace session metadata unreadable"), { code: "SESSION_METADATA_INVALID", cause: error });
      }
    }
    return count;
  }

  protected readMetadataObject(targetPath: string): Record<string, unknown> | null {
    const raw = readUtf8FileIfPresent(targetPath);
    return raw === null ? null : parseSessionMetadataObject(raw);
  }

  async detachSessionsFromProject(projectRoot: string): Promise<number> {
    const key = projectRootKey(projectRoot);
    if (!key) return 0;
    this.bumpProjectRootGeneration(key);
    this.detachedProjectRoots.add(key);
    return this.detachBindings(this.sessionMetadataTargets(), projectRoot);
  }

  // A restored file is not an authorization to restore its previous project.
  // Reuse the normal locked detach and index repair on restart.
  async recoverIsolatedChildren(): Promise<void> {
    if (!this.childStore) return;
    const targets = readdirIfPresent(this.sessionsDir)
      .filter(name => name.endsWith(".detached-unreadable"))
      .map(name => name.slice(0, -".detached-unreadable".length))
      .filter(id => this.isolationPath(id))
      .map(sessionId => ({ sessionId, targetPath: join(this.sessionsDir, `${sessionId}.meta.json`) }))
      .sort((a, b) => a.targetPath.localeCompare(b.targetPath));
    if (targets.length) await this.detachBindings(targets);
  }

  private async detachBindings(
    metadataTargets: Array<{ sessionId: string; targetPath: string }>, projectRoot?: string,
  ): Promise<number> {
    type DetachPlan = {
      sessionId: string;
      targetPath: string;
      version: string;
      normalized: SessionMetadata;
      next: Record<string, unknown>;
      marker?: string;
    };
    const owner = this.bindMetadataOwner();
    if (owner) await owner.ready(metadataTargets);

    let detachedCount = 0;
    const withAllMetadataLocks = async <T>(
      index: number,
      action: () => Promise<T>,
    ): Promise<T> => {
      const target = metadataTargets[index];
      if (!target) return await action();
      return await withFileLock(
        this.sessionMetadataLockPath(target.sessionId),
        async () => await withAllMetadataLocks(index + 1, action),
      );
    };

    await withAllMetadataLocks(0, async () => {
      owner?.verify();
      const plans: DetachPlan[] = [];
      // Preflight every candidate while all locks are held before rewriting any metadata.
      for (const { sessionId, targetPath } of metadataTargets) {
        try {
          const marker = this.isIsolatedChild(sessionId) ? this.isolationPath(sessionId) : undefined;
          if (!marker && projectRoot === undefined) continue;
          const original = marker && fileVersion(targetPath);
          const parsed = this.readForDetach(sessionId, targetPath, false);
          if (parsed === null || (!marker && (!projectRoot || !sessionMetadataInProject(parsed, projectRoot)))) continue;
          if (marker && (parsed.sessionKind !== "subagent" || !original || original !== fileVersion(targetPath))) {
            throw new Error("Invalid restored child metadata");
          }
          const normalized = normalizeSessionMetadata(parsed);
          const terminalTombstone = this.detachedWireTerminalTombstones.get(sessionId);
          const next = terminalTombstone
            ? applyDetachedWireTerminalTombstone(parsed, terminalTombstone)
            : detachProjectBinding(parsed);
          const version = fileVersion(targetPath);
          if (!version) throw new Error("Session metadata disappeared during preflight");
          plans.push({ sessionId, targetPath, version, normalized, next, marker });
        } catch (error) {
          // Return stable retryable errors; parser diagnostics may echo private source text.
          const errorName = error instanceof Error ? error.name : "UnknownError";
          log.warn("detachSessionsFromProject: invalid metadata for %s (%s)", sessionId, errorName);
          throw Object.assign(new Error("workspace session metadata detach incomplete"), {
            code: "SESSION_METADATA_INVALID",
            cause: error,
          });
        }
      }

      if (projectRoot === undefined && plans.length === 0) return;
      await this.withSearchSourceChange(async () => {
        // Keep root intent active through partial I/O failure so retry can repair metadata and the complete index.
        for (const { sessionId, targetPath, version, normalized, next, marker } of plans) {
          await this.replaceSessionFile(targetPath, JSON.stringify(next, null, 2), { version, metadataId: sessionId });
          if (marker) {
            unlinkIfPresent(marker);
            syncDirectorySync(this.sessionsDir);
          }
          const key = projectRootKey(normalized.projectRoot ?? projectRoot ?? "");
          const sessionTombstones = this.detachedProjectRootsBySession.get(sessionId)
            ?? new Set<string>();
          if (key) sessionTombstones.add(key);
          this.detachedProjectRootsBySession.set(sessionId, sessionTombstones);
          if (!this.detachedWireTerminalTombstones.has(sessionId)) {
            this.rememberDetachedWireTerminal(sessionId, {
              ...normalized,
              subAgentTaskState: (next as Partial<SessionMetadata>).subAgentTaskState,
            });
          }
          detachedCount += 1;
        }
      });
    });

    if (projectRoot !== undefined || detachedCount > 0) this.repairAllSessionSearchRowsForProjectDetach();
    return detachedCount;
  }

  // Existence must match conversation listing and return false for invalid ids.
  hasSessionTranscript(sessionId: unknown): boolean {
    if (!isValidSessionId(sessionId)) return false;
    return statPathIfPresent(join(this.sessionsDir, `${sessionId}.jsonl`)) !== null;
  }

  // Create missing transcripts exclusively so concurrent writers cannot be overwritten.
  touchSessionTranscript(sessionId: string, options: { bump: boolean }): boolean | Promise<boolean> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`touchSessionTranscript: invalid sessionId "${sessionId}"`);
    }
    this.assertSessionWritable(sessionId);
    const path = join(this.sessionsDir, `${sessionId}.jsonl`);
    try {
      writeFileSync(path, "", { encoding: "utf-8", flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (options.bump) {
      this.beforeTranscriptBump();
      const now = new Date();
      utimesSync(path, now, now);
    }
    return false;
  }

  protected beforeTranscriptBump(): void {}

  hasSessionMetadataFile(sessionId: string): boolean {
    if (!isValidSessionId(sessionId)) {
      throw new Error('hasSessionMetadataFile: invalid sessionId "' + sessionId + '"');
    }
    const path = join(this.sessionsDir, sessionId + ".meta.json");
    return readUtf8FileIfPresent(path) !== null;
  }

  // Consumers must distinguish a retryable read failure from missing or invalid metadata.
  // Read through the platform parser used for locked updates, without logging file contents.
  readSessionMetadataStrict(sessionId: string): SessionMetadataRead {
    if (!isValidSessionId(sessionId)) throw new Error("Invalid session ID");
    let raw: Record<string, unknown> | null;
    try {
      if (this.isIsolatedChild(sessionId)) return { failure: "isolated" };
      raw = this.readMetadataObject(join(this.sessionsDir, sessionId + ".meta.json"));
    } catch (error) {
      if (error instanceof SessionMetadataCorruptError) return { failure: "damaged" };
      return { failure: (error as NodeJS.ErrnoException)?.code === "EBUSY" ? "locked" : "unreadable" };
    }
    if (raw === null) return { failure: "missing" };
    try {
      return { metadata: normalizeSessionMetadata(raw) };
    } catch {
      return { failure: "damaged" };
    }
  }

  /** Null without a stored state or with a damaged one. Throws while the file cannot be read: another chat was open then, or none. */
  loadMainActiveSessionState(): MainActiveSessionState | null {
    const raw = readUtf8FileIfPresent(join(this.sessionsDir, ACTIVE_SESSION_STATE_FILE));
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const mode = parsed.mainActiveMode;
      if (mode !== "resume" && mode !== "fresh") return null;
      const id = parsed.mainActiveSessionId;
      const updatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString();
      const mainActiveSessionId = isValidSessionId(id) ? id : null;
      if (mode === "resume" && mainActiveSessionId) {
        // A chat of unknown kind stays named: opening it is refused until its record can be read.
        const metadata = metadataIfReadable(this.readSessionMetadataStrict(mainActiveSessionId));
        if (metadata?.sessionKind === "routine") {
          return {
            mainActiveMode: "fresh",
            mainActiveSessionId: null,
            updatedAt,
          };
        }
      }
      return {
        mainActiveMode: mode,
        mainActiveSessionId,
        updatedAt,
      };
    } catch (err) {
      log.warn(`loadMainActiveSessionState failed: %s`, (err as Error).message);
      return null;
    }
  }

  async saveMainActiveSessionState(state: MainActiveSessionState): Promise<void> {
    const targetPath = join(this.sessionsDir, ACTIVE_SESSION_STATE_FILE);
    const safe: MainActiveSessionState = {
      mainActiveMode: state.mainActiveMode,
      mainActiveSessionId:
        state.mainActiveMode === "fresh"
          ? null
          : isValidSessionId(state.mainActiveSessionId)
            ? state.mainActiveSessionId
            : null,
      updatedAt: state.updatedAt,
    };
    await this.saveActiveStateDocument(targetPath, JSON.stringify(safe, null, 2));
  }

  protected async preserveActiveState(targetPath: string, publish?: RecoveryCopyWriter): Promise<void> {
    const stored = await readFile(targetPath).catch((error: unknown) => {
      if (!isMissingPathError(error)) throw error;
    });
    if (stored && isDamagedActiveState(stored.toString("utf8"))) await preserveDamagedFile(targetPath, stored, "saved", publish);
  }

  protected async saveActiveStateDocument(targetPath: string, body: string): Promise<void> {
    await this.preserveActiveState(targetPath);
    await withFileLock(targetPath, async () => {
      await writeUtf8FileAtomic(targetPath, body);
    });
  }

  async markMainActiveFresh(): Promise<void> {
    await this.saveMainActiveSessionState({
      mainActiveSessionId: null,
      mainActiveMode: "fresh",
      updatedAt: new Date().toISOString(),
    });
  }

  async markMainActiveResume(sessionId: string): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`markMainActiveResume: invalid sessionId "${sessionId}"`);
    }
    await this.saveMainActiveSessionState({
      mainActiveSessionId: sessionId,
      mainActiveMode: "resume",
      updatedAt: new Date().toISOString(),
    });
  }

  // Assemble plain lists through pagination so row fields cannot drift between the two surfaces.
  listSessions(input: number | ListSessionsOptions = Number.POSITIVE_INFINITY): SessionListEntry[] {
    const options: ListSessionsOptions = typeof input === "number" ? { limit: input } : input;
    return this.listSessionsPage({ ...options, limit: options.limit ?? Number.POSITIVE_INFINITY });
  }

  // Resolve pane sessions from a lazy metadata index and update it on local writes and deletes.
  findPaneSession(paneTabId: string): string | undefined {
    let newest: { id: string; mtimeMs: number } | undefined;
    for (const id of this.paneSessionIndex().get(paneTabId) ?? []) {
      const stat = statPathIfPresent(join(this.sessionsDir, `${id}.jsonl`));
      if (!stat) continue;
      if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { id, mtimeMs: stat.mtimeMs };
    }
    return newest?.id;
  }

  private metadataForLists(sessionId: string): SessionMetadata | null {
    return metadataIfReadable(this.readSessionMetadataStrict(sessionId));
  }

  private paneSessionIndex(): Map<string, Set<string>> {
    if (this.paneSessions) return this.paneSessions.byTab;
    const byTab = new Map<string, Set<string>>();
    let complete = true;
    this.paneSessions = { byTab, bySession: new Map() };
    for (const file of readdirIfPresent(this.sessionsDir)) {
      if (!file.endsWith(".meta.json")) continue;
      const id = file.slice(0, -".meta.json".length);
      if (!isValidSessionId(id)) continue;
      const read = this.readSessionMetadataStrict(id);
      if ("metadata" in read) this.notePaneSession(id, read.metadata);
      else if (read.failure === "locked" || read.failure === "unreadable") complete = false;
    }
    // Read again next time, or the chat would stay without its pane for the whole run.
    if (!complete) this.paneSessions = null;
    return byTab;
  }

  protected notePaneSession(sessionId: string, metadata: SessionMetadata | null): void {
    const index = this.paneSessions;
    if (!index) return;
    // A session belongs to at most one pane. Reinsert even on a same-pane write
    // to preserve the existing tie order for transcripts with equal mtimes.
    const previous = index.bySession.get(sessionId);
    if (previous !== undefined) {
      const ids = index.byTab.get(previous);
      if (ids?.delete(sessionId) && ids.size === 0) index.byTab.delete(previous);
      index.bySession.delete(sessionId);
    }
    const tabId = metadata?.paneTabId;
    if (!tabId || metadata.archivedAt !== undefined) return;
    const ids = index.byTab.get(tabId) ?? new Set<string>();
    ids.add(sessionId);
    index.byTab.set(tabId, ids);
    index.bySession.set(sessionId, tabId);
  }

  listSubAgentSessionsForOrigin(originSessionId: string): RestoredSubAgentSession[] {
    if (!originSessionId) return [];
    const rows: RestoredSubAgentSession[] = [];
    const next: typeof this.spawnVersions = new Map();
    // Check each exclusion in directory order. Reading an earlier child can race a later reparent.
    for (const file of readdirIfPresent(this.sessionsDir)) {
      if (!file.endsWith(".jsonl")) continue;
      const id = file.slice(0, -".jsonl".length);
      const path = join(this.sessionsDir, `${id}.meta.json`);
      const version = metadataVersion(path);
      const cached = this.spawnVersions.get(id);
      if (cached && cached.origin !== originSessionId && cached.version === version) {
        next.set(id, cached);
        continue;
      }
      const stat = statPathIfPresent(join(this.sessionsDir, file));
      if (!stat) continue;
      const metadata = this.metadataForLists(id);
      const origin = metadata?.sessionKind === "subagent" && metadata.spawnId ? metadata.originSessionId : undefined;
      // Never index a failed read or attribute metadata to a replacement file.
      if (metadata && version && version === metadataVersion(path)) next.set(id, { origin, version });
      if (origin !== originSessionId || !metadata?.spawnId) continue;
      const model = storedSubAgentModel(metadata);
      rows.push({
        spawnId: metadata.spawnId,
        childSessionId: id,
        title: metadata.subAgentTitle ?? metadata.title ?? "",
        modifiedAt: stat.mtime,
        ...(metadata.subAgentTaskState ? { taskState: metadata.subAgentTaskState } : {}),
        ...(metadata.originToolUseId ? { toolUseId: metadata.originToolUseId } : {}),
        ...(model ? { model } : {}),
      });
    }
    this.spawnVersions = next;
    return rows.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
  }

  /** Share only versioned sidecars. Pages, individual rows and final hints each see the directory at their own read. */
  createSidebarListing() {
    const cache = new Map<string, { version: string; metadata: SessionMetadata }>();
    const readMetadata = (id: string) => {
      const path = join(this.sessionsDir, `${id}.meta.json`);
      const version = metadataVersion(path);
      const cached = cache.get(id);
      if (cached && cached.version === version) return cached.metadata;
      const metadata = this.metadataForLists(id);
      if (metadata && version) cache.set(id, { version, metadata });
      else cache.delete(id);
      return metadata;
    };
    return {
      listWorkBoardRunSessions: (options: ListSessionsOptions) =>
        this.readSessionPage({ ...options, kind: "subagent", workBoardRuns: true }, readMetadata),
      listSubAgentSessions: (options: ListSessionsOptions) =>
        this.readSessionPage({ ...options, kind: "subagent", workBoardRuns: false }, readMetadata),
      getSessionListEntry: (id: string) => {
        const entry = this.readSessionListEntry(id, readMetadata);
        return entry?.sessionKind === "subagent" ? entry : null;
      },
      listSubAgentSessionParents: () => this.listSubAgentSessionParents(readMetadata),
    };
  }

  /** Parent affordances require metadata only, without reading child summaries. */
  private listSubAgentSessionParents(readMetadata: MetadataReader): { originSessionId: string; projectRoot?: string }[] {
    return readdirIfPresent(this.sessionsDir).flatMap((file) => {
      if (!file.endsWith(".jsonl")) return [];
      const metadata = readMetadata(file.slice(0, -".jsonl".length));
      if (metadata?.sessionKind !== "subagent" || !isValidSessionId(metadata.originSessionId)) return [];
      return [{ originSessionId: metadata.originSessionId, ...(metadata.projectRoot ? { projectRoot: metadata.projectRoot } : {}) }];
    });
  }

  private ranking?: Promise<SessionOrder | undefined>;

  // Share only an in-flight ranking, never a page, project decision or transcript.
  // The caller resolves project authority after the await, before consuming it.
  prepareSessionListPage(limit: number): Promise<((options: ListSessionsOptions) => SessionListEntry[]) | undefined> {
    this.ranking ??= this.rankSessionFiles(limit).finally(() => { this.ranking = undefined; });
    return this.ranking.then(order => order && ((options: ListSessionsOptions) => {
      order.current?.();
      if (this.listDirectoryVersion() !== order.directory) return this.listSessionsPage(options);
      const page = this.readSessionPage(options, id => this.metadataForLists(id), order.files, order.partial);
      // A cursor, project or kind filter can exhaust the native prefix.
      if (order.partial && page.length < (options.limit ?? Infinity)) return this.listSessionsPage(options);
      return page;
    }));
  }

  private listDirectoryVersion(): string {
    if (realpathSync(this.sessionsDir) !== this.sessionDirectoryIdentity) throw new Error("Session directory changed");
    return versionOf(statSync(this.sessionsDir, { bigint: true }));
  }

  protected sessionCatalog(_names: string[]): { read: () => Promise<SessionFile[] | undefined>; current: () => void } | undefined {
    return undefined;
  }

  private async rankSessionFiles(limit: number, retry = true): Promise<SessionOrder | undefined> {
    const directory = this.listDirectoryVersion();
    const names = (await readdir(this.sessionsDir)).filter(name => name.endsWith(".jsonl"));
    if (names.length <= 2 * limit) return;
    // A rewrite need not change the parent timestamp. An observed change
    // invalidates this hint, even when the edited row was outside the page.
    let changed = false;
    const invalidate = () => { changed = true; };
    let watcher: ReturnType<typeof watch>;
    try {
      watcher = watch(this.sessionsDir, { persistent: false }, (_event, name) => {
        if (!name || name.endsWith(".jsonl")) invalidate();
      });
    } catch { return; }
    watcher.on("error", invalidate);
    try {
      const catalog = this.sessionCatalog(names);
      const ranked = await catalog?.read();
      // Only valid transcript names participate in a local fallback. A sync
      // copy can cause a native decline even when the profile is unchanged.
      const candidates = catalog && !ranked ? names.filter(name => isValidSessionId(name.slice(0, -6))) : names;
      const files = ranked ?? await this.statSessionFiles(candidates, () => changed, invalidate);
      catalog?.current();
      if (!changed && this.listDirectoryVersion() === directory) {
        // Resolve ties with the same locale for both native and local pages.
        return { directory, files: files.sort(compareSessionFiles), partial: files.length < candidates.length, current: catalog?.current };
      }
    } finally {
      watcher.close();
    }
    // At most one more async pass for an overlapping save. Under sustained
    // churn leave the decision to the existing checked synchronous reader.
    if (retry) return this.rankSessionFiles(limit, false);
  }

  private async statSessionFiles(names: string[], changed: () => boolean, invalidate: () => void) {
    const files: SessionFile[] = [];
    // Each lane reuses one callback and owns one outstanding stat. The
    // directory supplies the leaf names, not caller-controlled paths.
    const prefix = this.sessionsDir + sep;
    let next = 0;
    const lane = () => new Promise<void>((done, reject) => {
      let name: string;
      const request = () => {
        if (changed() || next >= names.length) return done();
        name = names[next++];
        try { statFile(prefix + name, received); }
        catch (error) { invalidate(); reject(error); }
      };
      const received = (error: NodeJS.ErrnoException | null, file: Stats) => {
        if (error) {
          invalidate();
          if (isMissingPathError(error)) done();
          else reject(error);
          return;
        }
        files.push({ id: name.slice(0, -6), size: file.size, modifiedAt: file.mtime });
        request();
      };
      request();
    });
    await Promise.all(Array.from({ length: Math.min(32, names.length) }, lane));
    return files;
  }

  listSessionsPage(options: ListSessionsOptions = {}): SessionListEntry[] {
    return this.readSessionPage(options, (id) => this.metadataForLists(id));
  }

  /** The ids `listSessions` lists, in its order, without reading a transcript. */
  listSessionIds(options: ListSessionsOptions = {}): string[] {
    return this.readScopedPage(options, (id) => this.metadataForLists(id), ({ id }) => id);
  }

  private readSessionPage(options: ListSessionsOptions, readMetadata: MetadataReader, order?: SessionFile[], partial = false): SessionListEntry[] {
    return this.readScopedPage(options, readMetadata, (session) => this.toSessionListEntry(session, readMetadata), false, order, partial);
  }

  private readScopedPage<T>(options: ListSessionsOptions, readMetadata: MetadataReader,
    toRow: (session: SessionFile & { metadata: SessionMetadata | null }) => T, verifyAll = false, order?: SessionFile[], partial = false): T[] {
    const limit = Number.isFinite(options.limit)
      ? Math.max(0, Math.floor(options.limit ?? 0))
      : Number.POSITIVE_INFINITY;
    if (limit === 0) return [];
    const beforeTime = options.before?.getTime();
    const beforeId = options.beforeId;
    const afterTime = options.after?.getTime();
    // Reconcile external deletions against the full directory, before filtering by cursor or scope.
    const missing = new Set(partial ? [] : this.sessionSummaries.keys());
    const files = order ? [] : readdirIfPresent(this.sessionsDir).filter((f) => f.endsWith(".jsonl"));
    // Rank large directories without opening every transcript. Path stats never authorize
    // a summary or sidecar read. Confirm each candidate by descriptor before using it.
    const deferOpen = !!order || (!verifyAll && files.length > 2 * limit);
    const ranked = order ?? files
      .flatMap((f) => {
        const path = join(this.sessionsDir, f);
        const stat = deferOpen ? statSync(path, { throwIfNoEntry: false }) : statPathIfPresent(path);
        if (!stat) return [];
        const id = f.replace(".jsonl", "");
        return {
          id,
          modifiedAt: stat.mtime,
          size: stat.size,
        };
      });
    const candidates = ranked.filter((session) => {
      missing.delete(session.id);
      const t = session.modifiedAt.getTime();
      if (afterTime !== undefined && !Number.isNaN(afterTime) && t < afterTime) return false;
      if (beforeTime === undefined || Number.isNaN(beforeTime)) return true;
      if (t < beforeTime) return true;
      return t === beforeTime && beforeId !== undefined && session.id < beforeId;
    });
    if (!order) candidates.sort(compareSessionFiles);
    for (const id of missing) this.sessionSummaries.delete(id);
    const page: T[] = [];
    for (const session of candidates) {
      if (!isValidSessionId(session.id)) {
        throw new InvalidSessionFilenameError(`session list: invalid sessionId "${session.id}"`);
      }
      if (deferOpen) {
        const stat = statPathIfPresent(join(this.sessionsDir, `${session.id}.jsonl`));
        if (!stat || stat.size !== session.size || stat.mtime.getTime() !== session.modifiedAt.getTime()) {
          // Retry the full descriptor scan once when a concurrent edit invalidates the ranking.
          return this.readScopedPage(options, readMetadata, toRow, true);
        }
      }
      if (this.isIsolatedChild(session.id)) continue;
      const metadata = readMetadata(session.id);
      if (!matchesSessionScope(metadata, options)) continue;
      page.push(toRow({ ...session, metadata }));
      if (page.length === limit) break;
    }
    return page;
  }

  /** Read one row without enumerating unrelated histories. */
  getSessionListEntry(sessionId: string): SessionListEntry | null {
    return this.readSessionListEntry(sessionId, (id) => this.metadataForLists(id));
  }

  private readSessionListEntry(sessionId: string, readMetadata: MetadataReader): SessionListEntry | null {
    if (!isValidSessionId(sessionId) || this.isIsolatedChild(sessionId)) return null;
    const stat = statPathIfPresent(join(this.sessionsDir, `${sessionId}.jsonl`));
    if (!stat) return null;
    return this.toSessionListEntry({ id: sessionId, modifiedAt: stat.mtime, size: stat.size, metadata: readMetadata(sessionId) }, readMetadata);
  }

  private toSessionListEntry(
    session: SessionFile & { metadata: SessionMetadata | null },
    readMetadata?: MetadataReader,
  ): SessionListEntry {
    const metadata = session.metadata;
    const sessionKind = metadata?.sessionKind ?? normalizeSessionKind(undefined);
    const workBoardItemId = sessionKind === "subagent"
      ? parseWorkBoardOriginSessionId(metadata?.originSessionId)
      : null;
    const summary = session.size > MAX_SESSION_FILE_BYTES
      ? {
          title: metadata?.routineTitle
            ? t("be_memoryManager.sessionTitleWithRoutine", { routineTitle: metadata.routineTitle })
            : t("be_memoryManager.sessionTitleShort", { id: session.id.slice(0, 8) }),
          preview: t("be_memoryManager.sessionPreviewTooLarge"),
        }
      : this.readSessionSummary(session.id, session.size, !!metadata?.checkpoints, readMetadata);
    return {
      id: session.id,
      modifiedAt: session.modifiedAt,
      sessionKind,
      title: resolveConversationTitle({ sessionId: session.id, title: metadata?.title || metadata?.subAgentTitle || summary.title, routineTitle: metadata?.routineTitle }, t),
      preview: summary.preview,
      routineId: metadata?.routineId,
      routineTitle: metadata?.routineTitle,
      routineFiredAt: metadata?.routineFiredAt,
      ...(metadata?.projectRoot ? { projectRoot: metadata.projectRoot } : {}),
      ...(metadata?.projectName ? { projectName: metadata.projectName } : {}),
      ...(workBoardItemId !== null ? { workBoardItemId } : {}),
      ...(isValidSessionId(metadata?.originSessionId) ? { originSessionId: metadata.originSessionId } : {}),
      ...(metadata?.paneTabId ? { paneTabId: metadata.paneTabId } : {}),
      ...(metadata?.parentSessionId ? { parentSessionId: metadata.parentSessionId } : {}),
      ...(metadata?.branchedFromCompactNum !== undefined ? { branchedFromCompactNum: metadata.branchedFromCompactNum } : {}),
      ...(metadata?.branchedAt ? { branchedAt: metadata.branchedAt } : {}),
      ...(metadata?.archivedAt ? { archivedAt: metadata.archivedAt } : {}),
      ...(metadata?.unreadSince ? { unreadSince: metadata.unreadSince } : {}),
    };
  }

  listSessionsByRoutine(routineId: string, limit = Number.POSITIVE_INFINITY): SessionListEntry[] {
    return this.listSessions({ kind: "routine", routineId, limit });
  }

  // Append in memory only; callers must persist the updated metadata.
  appendCheckpoint(metadata: SessionMetadata, checkpoint: Checkpoint): SessionMetadata {
    const existing = Array.isArray(metadata.checkpoints) ? metadata.checkpoints : [];
    return { ...metadata, checkpoints: [...existing, checkpoint] };
  }

  // Prune only discarded checkpoint boundaries and their snapshots before saving rewind state.
  async pruneCheckpointsDiscardedByRewind(
    sessionId: string,
    discardedMessages: readonly unknown[],
  ): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`pruneCheckpointsDiscardedByRewind: invalid sessionId "${sessionId}"`);
    }
    const discardedCompactNums = new Set<number>();
    for (const message of discardedMessages) {
      if (!isCompactBoundaryRecord(message)) continue;
      const meta = isRecord(message) && isRecord(message.meta) ? message.meta : {};
      if (typeof meta.compactNum === "number") discardedCompactNums.add(meta.compactNum);
    }
    if (discardedCompactNums.size === 0) return;

    const removals = new Map<number, () => Promise<void>>();
    await this.updateSessionMetadata(sessionId, metadata => {
      const checkpoints = metadata?.checkpoints;
      if (!metadata || !checkpoints?.length) return undefined;
      const kept = checkpoints.filter(
        (checkpoint) =>
          checkpoint.compactNum === undefined || !discardedCompactNums.has(checkpoint.compactNum),
      );
      if (kept.length === checkpoints.length) return undefined;

      // Bind removals to the actual discarded metadata, not every numeric
      // boundary in the input. Never lose recovery files on metadata failure.
      const prepare = this.checkpointRetirement(sessionId);
      for (const { compactNum } of checkpoints) {
        if (compactNum === undefined || !discardedCompactNums.has(compactNum)) continue;
        if (!Number.isSafeInteger(compactNum) || compactNum < 1 || removals.has(compactNum)) {
          throw new Error("Ambiguous checkpoint identity");
        }
        const path = join(this.checkpointsDir, sessionId, `${compactNum}.jsonl`);
        removals.set(compactNum, prepare?.("snapshot", compactNum) ?? (async () => rmSync(path, { force: true })));
      }

      // Clear the preamble only when its latest checkpoint disappears; losing older checkpoints leaves it valid.
      const latestCompactNum = checkpoints
        .map((checkpoint) => checkpoint.compactNum)
        .filter((compactNum): compactNum is number => compactNum !== undefined)
        .reduce<number | undefined>(
          (highest, compactNum) => (highest === undefined || compactNum > highest ? compactNum : highest),
          undefined,
        );
      const latestSurvives =
        latestCompactNum === undefined || !discardedCompactNums.has(latestCompactNum);
      const { summaryPreamble: _describedDiscardedTurns, ...withoutPreamble } = metadata;
      return {
        ...(latestSurvives ? metadata : withoutPreamble),
        checkpoints: kept.length > 0 ? kept : undefined,
      };
    });
    if (!removals.size) return;
    await this.withSearchSourceChange(async () => {
      for (const [compactNum, retire] of removals) {
        try {
          await retire();
        } catch (err) {
          log.warn({ sessionId, compactNum }, `pruneCheckpointsDiscardedByRewind: failed to remove snapshot: ${errorMessage(err)}`);
        }
      }
    });
  }

  // Cap the preamble and return updated metadata without persisting it.
  setSummaryPreamble(metadata: SessionMetadata, preamble: string): SessionMetadata {
    const truncated = preamble.length > MAX_SUMMARY_PREAMBLE_CHARS
      ? preamble.slice(0, MAX_SUMMARY_PREAMBLE_CHARS)
      : preamble;
    return { ...metadata, summaryPreamble: truncated };
  }

  isSessionDeletionActive(sessionId: string): boolean {
    return this.deletingSessions.has(sessionId);
  }

  async tryTrackSessionDeletion<T>(sessionId: string, remove: () => Promise<T>): Promise<T | undefined> {
    if (this.isSessionDeletionActive(sessionId)) return undefined;
    this.deletingSessions.add(sessionId);
    try {
      return await remove();
    } finally {
      this.deletingSessions.delete(sessionId);
    }
  }

  protected assertSessionWritable(sessionId: string): void {
    if (this.isIsolatedChild(sessionId)) throw new Error("Isolated child session");
    if (this.unavailableArchives.has(sessionId)) throw new Error("Unverified session archive");
    if (this.wasSessionDeleted(sessionId) || (!isSuggestionsSession(sessionId)
      && this.isSessionDeletionPending?.(sessionId) && !this.hasSessionTranscript(sessionId))) {
      throw new Error("Conversation was deleted");
    }
  }

  wasSessionDeleted(sessionId: string): boolean {
    return isValidSessionId(sessionId) && !isSuggestionsSession(sessionId)
      && statPathIfPresent(this.deletionMarkerPath(sessionId)) !== null && !this.hasSessionTranscript(sessionId);
  }

  setSessionDeletingHandler(handler: NonNullable<SessionRepository["sessionDeleting"]>, isPending?: (sessionId: string) => boolean): void {
    this.sessionDeleting = handler;
    this.isSessionDeletionPending = isPending;
  }

  protected prepareDeletionMarker(_sessionId: string): { mark(): Promise<void>; clear(): Promise<void> } | undefined {
    return undefined;
  }

  private async clearDeletionMarker(sessionId: string): Promise<void> {
    const owner = this.prepareDeletionMarker(sessionId);
    if (owner) await owner.clear();
    else unlinkIfPresent(this.deletionMarkerPath(sessionId));
  }

  async pruneSessionDeletionMarkers(referencedIds: ReadonlySet<string>, sessionId?: string): Promise<void> {
    const candidates = sessionId === undefined ? readdirSync(this.sessionsDir)
      .filter((name) => name.startsWith(".") && name.endsWith(".deleted"))
      .map((name) => name.slice(1, -".deleted".length)) : [sessionId];
    for (const id of candidates) {
      if (!isValidSessionId(id) || referencedIds.has(id)) continue;
      try {
        await this.clearDeletionMarker(id);
      } catch (error) {
        log.warn("Conversation deletion marker could not be pruned for %s: %s", id, errorMessage(error));
      }
    }
  }

  async deleteSession(sessionId: string, confirmedScheduleIds?: ReadonlySet<string>): Promise<void> {
    if (!isValidSessionId(sessionId)) {
      log.warn({ sessionId }, "unsafe caller-provided sessionId rejected in deleteSession");
      return;
    }
    const removeArtifacts = () => withFileLock(join(this.sessionsDir, `${sessionId}.jsonl`),
      () => this.removeMarkedSessionArtifacts(sessionId), { createTarget: false });
    if (this.sessionDeleting) await this.sessionDeleting(sessionId, removeArtifacts, confirmedScheduleIds);
    else await removeArtifacts();
  }

  async recoverSessionDeletion(sessionId: string, options?: {
    reserve(): Promise<boolean>;
    onContention?: () => void;
  }): Promise<boolean | undefined> {
    if (!isValidSessionId(sessionId)) throw new Error("Invalid conversation ID");
    const path = join(this.sessionsDir, `${sessionId}.jsonl`);
    let acquired = false;
    const recover = async () => {
      acquired = true;
      // Waiting for a live or abandoned lease is not a recovery attempt.
      // Reserve durably before the first operation on this conversation.
      if (options && !await options.reserve()) return undefined;
      if (this.hasSessionTranscript(sessionId)) {
        if (!isSuggestionsSession(sessionId)) await this.clearDeletionMarker(sessionId);
        return false;
      }
      await this.removeMarkedSessionArtifacts(sessionId);
      return true;
    };
    if (options?.onContention) {
      try {
        return await withFileLock(path, recover, { createTarget: false, retries: 0 });
      } catch (error) {
        // Never replay an operation that started, even if the callback
        // itself encountered a different locked file.
        if (acquired || (error as NodeJS.ErrnoException)?.code !== "ELOCKED") throw error;
        options.onContention();
      }
    }
    // Cover a dead writer's ten-second lease without displacing a living writer.
    return withFileLock(path, recover, { createTarget: false, retries: 26 });
  }

  private deletionMarkerPath(sessionId: string): string {
    return join(this.sessionsDir, `.${sessionId}.deleted`);
  }

  private async removeMarkedSessionArtifacts(sessionId: string): Promise<void> {
    // The fixed Suggestions conversation is recreated by the host after clearing it.
    const markDeleted = !isSuggestionsSession(sessionId);
    const marker = this.deletionMarkerPath(sessionId);
    const hadTranscript = this.hasSessionTranscript(sessionId);
    const alreadyMarked = markDeleted && statPathIfPresent(marker) !== null;
    const owner = markDeleted ? this.prepareDeletionMarker(sessionId) : undefined;
    if (owner) await owner.mark();
    else if (markDeleted) {
      // Stage the marker before unlinking. It blocks writes once the transcript is gone.
      const namespace = openFeatureNamespace("sessions", this.aveDir, { role: "ordinary" });
      if (!await namespace.writeExistingJson(basename(marker), true)) {
        throw new Error("Session directory changed before deletion marker publication");
      }
    }
    try {
      await this.deleteSessionArtifacts(sessionId);
      // A bound deletion flushes the pinned marker after the transcript commit point.
      if (markDeleted && !owner) syncExistingFileSync(marker);
    } catch (error) {
      if (markDeleted && ((!alreadyMarked && !hadTranscript) || this.hasSessionTranscript(sessionId))) {
        try {
          if (owner) await owner.clear();
          else unlinkIfPresent(marker);
        } catch (cleanupError) {
          log.warn("Conversation deletion marker remains pending for %s: %s", sessionId, errorMessage(cleanupError));
        }
      }
      throw error;
    }
    // The undo ledger is shared across sessions. Retire its originals only
    // after confirmed deletion, outside the marker rollback path. A failed
    // cleanup leaves the intent in place for deletion recovery to retry.
    await deleteCodeCheckpoints(sessionId);
  }

  protected prepareSessionDeletion(_sessionId: string): (() => Promise<void>) | undefined {
    return undefined;
  }

  // Retain the stable metadata lock target for waiting operations.
  protected async deleteSessionArtifacts(sessionId: string): Promise<void> {
    await withFileLock(this.sessionMetadataLockPath(sessionId), async () => {
      const removeFiles = this.prepareSessionDeletion(sessionId);
      if (!removeFiles) {
        await deleteHeldResults(sessionId);
        for (const dir of [join(this.sessionsDir, sessionId), join(this.checkpointsDir, sessionId), join(this.aveDir, "diff-cache", sessionId)]) {
          await platformHost.retryTransientLock(() => rm(dir, { recursive: true, force: true }), 3);
        }
      }
      await this.deleteSessionSearchSource(sessionId, async () => {
        const transcript = join(this.sessionsDir, `${sessionId}.jsonl`);
        if (removeFiles) {
          // Keep delivery suppression across refusals and uncertain commits.
          await removeFiles();
          forgetHeldResults(sessionId);
        } else {
          unlinkIfPresent(join(this.checkpointsDir, `${sessionId}.transfer`));
          unlinkIfPresent(join(this.sessionsDir, `${sessionId}.meta.json`));
          // Recovery uses the transcript as the commit point for artifact removal.
          unlinkIfPresent(transcript);
        }
        const marker = this.isolationPath(sessionId);
        if (marker) unlinkIfPresent(marker);
        this.sessionSummaries.delete(sessionId);
        transcriptWriteStates.delete(transcript);
        this.detachedProjectRootsBySession.delete(sessionId);
        this.detachedWireTerminalTombstones.delete(sessionId);
        this.notePaneSession(sessionId, null);
      });
    });
  }

  protected async deleteSessionSearchSource(sessionId: string, remove: () => Promise<void>): Promise<void> {
    await remove();
    this.lastProjection = undefined;
    this.withOpenIndex(index => index.deleteSession(sessionId));
    if (this.owedSearchRows.delete(sessionId)) this.settleOwedSearchRows();
  }

  private toolResultArtifactsDir(sessionId: string): string {
    return join(this.sessionsDir, sessionId, "tool-results");
  }

  private toolResultArtifactPaths(sessionId: string, toolUseId: string): { key: string; contentPath: string; metaPath: string } {
    const key = toolUseArtifactKey(toolUseId);
    const dir = this.toolResultArtifactsDir(sessionId);
    return {
      key,
      contentPath: join(dir, `${key}.txt`),
      metaPath: join(dir, `${key}.json`),
    };
  }

  protected bindToolResultWriter(_sessionId: string):
    ((key: string, content: string, metadata: string, hash: string) => Promise<void>) | undefined {
    return undefined;
  }

  private writeToolResultArtifact(
    sessionId: string,
    persist: (key: string, content: string, metadata: string, hash: string) => void,
    message: { toolUseId: string; toolName?: unknown; content: string },
    truncated: ToolResultTruncatedInfo,
  ): boolean {
    const byteLength = Buffer.byteLength(message.content, "utf8");
    if (byteLength > MAX_TOOL_RESULT_ARTIFACT_BYTES) {
      log.warn(
        {
          sessionId,
          toolUseId: message.toolUseId,
          byteLength,
          maxBytes: MAX_TOOL_RESULT_ARTIFACT_BYTES,
        },
        "tool_result artifact skipped because it exceeds the host storage cap",
      );
      return false;
    }
    const paths = this.toolResultArtifactPaths(sessionId, message.toolUseId);
    const sha256 = sha256Text(message.content);
    const metadata = JSON.stringify({
      toolUseId: message.toolUseId,
      ...(typeof message.toolName === "string" ? { toolName: message.toolName } : {}),
      truncated,
      sha256,
      createdAt: new Date().toISOString(),
    }, null, 2);
    persist(paths.key, message.content, metadata, sha256);
    return true;
  }

  protected async prepareSessionMessagesForDisk(sessionId: string, messages: unknown[]): Promise<{
    messages: unknown[];
    keepArtifactKeys: Set<string>;
    keepCaptureIds: Set<string>;
  }> {
    let writer: ReturnType<SessionRepository["bindToolResultWriter"]>;
    let pending: Map<string, () => Promise<void>> | undefined;
    const persist = (key: string, content: string, metadata: string, hash: string) => {
      writer ??= this.bindToolResultWriter(sessionId);
      const publish = writer;
      if (publish) {
        // Repeated call IDs retain the last result. Publish in order so a
        // failed grant cannot leave competing requests for the same file.
        pending ??= new Map();
        pending.set(key, () => publish(key, content, metadata, hash));
        return;
      }
      const directory = this.toolResultArtifactsDir(sessionId);
      ensureSessionDirectory(directory, { recursive: true, mode: 0o700 });
      writeFileSync(join(directory, `${key}.txt`), content, { encoding: "utf-8", mode: 0o600 });
      writeFileSync(join(directory, `${key}.json`), metadata, { encoding: "utf-8", mode: 0o600 });
    };
    const keepArtifactKeys = new Set<string>();
    const keepCaptureIds = new Set<string>();
    const prepared = messages.map((rawMessage) => {
      const stored = this.normalizeStoredOutputCapture(sessionId, rawMessage);
      if (!isToolResultRecord(stored)) return stored;

      // Persist a clone without live-only image bytes; never mutate the caller's in-memory tool result. The mark is on the
      // image's own row, since progress saves append later rows without seeing this one again.
      let message = stored;
      if ("image" in stored && stored.image !== undefined) {
        const { image: _image, ...rest } = stored;
        message = { ...rest, meta: { ...(isRecord(stored.meta) ? stored.meta : {}), imageNotSaved: true } } as typeof stored;
      }
      const base = message;

      const meta = isRecord(message.meta) ? message.meta : {};
      const outputArtifact = normalizeToolOutputArtifactInfo(meta.outputArtifact);
      if (meta.outputArtifactUnavailable === true) return base;
      if (outputArtifact) {
        // Persist bounded canonical previews and validated host references, never provider-recovery projections.
        keepCaptureIds.add(outputArtifact.captureId);
        const { serializedStub: _stub, truncated: _truncated, ...captureMeta } = meta;
        return {
          ...base,
          content: readBoundedTextWindow(message.content, 0, MAX_TOOL_OUTPUT_PREVIEW_CHARS).text,
          meta: { ...captureMeta, outputArtifact },
        };
      }

      let truncated = normalizeTruncatedInfo(meta.truncated);
      const compactedAt = typeof meta.compactedAt === "string" ? meta.compactedAt : undefined;
      let artifactUnavailable = normalizeArtifactUnavailable(meta.artifactUnavailable);
      // A stripped stub is recognised only by its exact grammar; a truncated stub is confirmed by its artifact below.
      const isStrippedStub = isToolResultStrippedStub(message.content);
      const hasStubPrefix = isStrippedStub || message.content.startsWith("[tool_result truncated by host");
      const isSerializedStub = hasStubPrefix && (meta.serializedStub === true || !truncated);
      let previewContent = isSerializedStub ? null : message.content;

      // A result the host cleared (meta.compactedAt) keeps its text as an artifact, so read_tool_result_chunk still recovers it
      // after a reload. Its saved stub keeps its bytes on every later save: a resumed request repeats the one before it.
      if (compactedAt !== undefined && !truncated && (isStrippedStub || !hasStubPrefix)) {
        const paths = this.toolResultArtifactPaths(sessionId, message.toolUseId);
        if (isStrippedStub) {
          if (this.loadToolResultArtifact(sessionId, message.toolUseId)) keepArtifactKeys.add(paths.key);
          return { ...base, meta: { ...meta, serializedStub: true } };
        }
        const stored = this.writeToolResultArtifact(sessionId, persist, message, {
          originalLines: countLines(message.content),
          originalTokens: budgetTokens(message.content),
          originalBytes: Buffer.byteLength(message.content, "utf8"),
          trimmedAt: compactedAt,
        });
        if (stored) keepArtifactKeys.add(paths.key);
        return {
          ...base,
          content: buildToolResultStrippedStub(
            message.toolUseId,
            typeof message.toolName === "string" ? message.toolName : undefined,
            message.content.length,
          ),
          meta: {
            ...meta,
            ...(stored ? {} : { artifactUnavailable: { reason: "artifact-too-large", maxBytes: MAX_TOOL_RESULT_ARTIFACT_BYTES } }),
            serializedStub: true,
          },
        };
      }

      if (truncated) {
        const paths = this.toolResultArtifactPaths(sessionId, message.toolUseId);
        if (!isSerializedStub) {
          if (this.writeToolResultArtifact(sessionId, persist, message, truncated)) {
            keepArtifactKeys.add(paths.key);
            artifactUnavailable = null;
          } else {
            artifactUnavailable = {
              reason: "artifact-too-large",
              maxBytes: MAX_TOOL_RESULT_ARTIFACT_BYTES,
            };
          }
        } else if (!artifactUnavailable) {
          keepArtifactKeys.add(paths.key);
          previewContent = this.loadToolResultArtifact(sessionId, message.toolUseId)?.content ?? null;
        }
      } else if (isSerializedStub) {
        const paths = this.toolResultArtifactPaths(sessionId, message.toolUseId);
        const artifact = this.loadToolResultArtifact(sessionId, message.toolUseId);
        if (artifact) {
          keepArtifactKeys.add(paths.key);
          truncated = artifact.truncated;
          if (compactedAt === undefined) {
            return {
              ...base,
              content: buildToolResultTruncatedStub(
                message.toolUseId,
                message.toolName as string | undefined,
                artifact.truncated,
                artifact.content,
              ),
              meta: {
                ...meta,
                truncated: artifact.truncated,
                ...(artifactUnavailable ? { artifactUnavailable } : {}),
                serializedStub: true,
              },
            };
          }
        }
      }

      if (!truncated && compactedAt === undefined) return base;
      // A stale result already persisted as a stub keeps its bytes: re-stubbing would record the stub's own length as origLen
      // and change the provider prefix on every resume.
      if (!truncated && isStrippedStub) return { ...base, meta: { ...meta, serializedStub: true } };

      const content = truncated
        ? buildToolResultTruncatedStub(
              message.toolUseId,
              typeof message.toolName === "string" ? message.toolName : undefined,
              truncated,
              previewContent,
              artifactUnavailable ? { artifactUnavailable } : undefined,
            )
        : buildToolResultStrippedStub(
            message.toolUseId,
            typeof message.toolName === "string" ? message.toolName : undefined,
            message.content.length,
          );
      return {
        ...base,
        content,
        meta: {
          ...meta,
          ...(truncated ? { truncated } : {}),
          ...(artifactUnavailable ? { artifactUnavailable } : {}),
          serializedStub: true,
        },
      };
    });

    if (pending) for (const write of pending.values()) await write();
    return { messages: prepared, keepArtifactKeys, keepCaptureIds };
  }

  private rememberReferences(path: string, version: string, references: ArtifactReferences): void {
    // Bound retention even when many sessions are opened or checkpoints are pruned externally.
    this.artifactReferences.delete(path);
    if (this.artifactReferences.size >= 256) {
      const oldest = this.artifactReferences.keys().next();
      if (!oldest.done) this.artifactReferences.delete(oldest.value);
    }
    this.artifactReferences.set(path, { version, ...references });
  }

  private readArtifactReferences(path: string): ArtifactReferences {
    const version = fileVersion(path);
    const cached = this.artifactReferences.get(path);
    if (cached && cached.version === version) return cached;
    const captureIds = new Set<string>();
    const resultKeys = new Set<string>();
    const references = { captureIds, resultKeys };
    if (!version) return references;
    const raw = readUtf8FileIfPresent(path);
    if (raw === null) return references;
    for (const line of parseJsonlLines(raw)) {
      let row: unknown;
      try { row = JSON.parse(line); } catch { continue; }
      if (!isToolResultRecord(row)) continue;
      const meta = isRecord(row.meta) ? row.meta : {};
      const info = normalizeToolOutputArtifactInfo(meta.outputArtifact);
      if (info) captureIds.add(info.captureId);
      if (!normalizeArtifactUnavailable(meta.artifactUnavailable)
        && (isToolResultStubContent(row.content) || normalizeTruncatedInfo(meta.truncated))) {
        resultKeys.add(toolUseArtifactKey(row.toolUseId));
      }
    }
    this.rememberReferences(path, version, references);
    return references;
  }

  private checkpointReferences(sessionId: string): ArtifactReferences | undefined {
    const captureIds = new Set<string>();
    const resultKeys = new Set<string>();
    const dir = join(this.checkpointsDir, sessionId);
    for (const entry of readdirIfPresent(dir)) {
      if (!entry.endsWith(".jsonl")) continue;
      // Never prune unaccounted artifacts or load a multi-GiB checkpoint as a string.
      if (isLargeSessionFile(join(dir, entry))) return;
      const references = this.readArtifactReferences(join(dir, entry));
      for (const id of references.captureIds) captureIds.add(id);
      for (const key of references.resultKeys) resultKeys.add(key);
    }
    return { captureIds, resultKeys };
  }

  private cleanupToolOutputArtifacts(sessionId: string, persisted: Set<string>, keep: Set<string>): void {
    const unpublished = this.unpublishedOutputCaptures.get(sessionId);
    for (const id of persisted) {
      unpublished?.delete(id);
      keep.add(id);
    }
    for (const id of unpublished ?? []) keep.add(id);
    this.toolOutputArtifacts.prune(sessionId, keep);
  }

  private cleanupToolResultArtifacts(sessionId: string, keepArtifactKeys: Set<string>, checkpointKeys: Set<string>): void {
    const dir = this.toolResultArtifactsDir(sessionId);
    const entries = readdirIfPresent(dir);
    for (const entry of entries) {
      const interrupted = /^([0-9a-f]{32})\.txt\.([0-9a-f]{64})\.pending$/u.exec(entry);
      if (interrupted && (keepArtifactKeys.has(interrupted[1]) || checkpointKeys.has(interrupted[1]))) {
        try {
          const meta: unknown = JSON.parse(readFileSync(join(dir, `${interrupted[1]}.json`), "utf8"));
          if (isRecord(meta) && meta.sha256 === interrupted[2]) continue;
        } catch { continue; }
      }
      const key = entry.replace(/\.(txt|json)$/u, "");
      if (keepArtifactKeys.has(key) || checkpointKeys.has(key)) continue;
      try {
        unlinkSync(join(dir, entry));
      } catch (err) {
        log.warn(`cleanupToolResultArtifacts: failed to remove ${entry}: ${(err as Error).message}`);
      }
    }
  }

  // Enforce a private sessions-root mode explicitly; permissive umasks must not leave capture storage group-writable.
  private restrictSessionsDirWrites(): void {
    if (process.platform === "win32") return;
    let fd: number;
    try {
      fd = openSync(this.sessionsDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
      // O_DIRECTORY may report a trailing link as ENOTDIR; leave linked roots for the store's authorization decision.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOTDIR") return;
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (stat.uid === process.getuid?.() && (stat.mode & 0o022) !== 0) fchmodSync(fd, stat.mode & 0o7755);
    } finally { closeSync(fd); }
  }

  // Derive summaries only from string user/assistant content so disk and in-memory paths agree.
  protected deriveSessionSummary(
    sessionId: string,
    messages: unknown[] | null,
  ): SessionSummary {
    if (!Array.isArray(messages)) {
      return {
        title: t("be_memoryManager.sessionTitleShort", { id: sessionId.slice(0, 8) }),
        preview: t("be_memoryManager.sessionPreviewEmpty"),
      };
    }

    let lastUser = "";
    let lastContent = "";
    for (const message of messages) {
      const normalized = previewText(message);
      if (normalized === undefined) continue;
      lastContent = normalized;
      if ((message as Record<string, unknown>).role === "user") lastUser = normalized;
    }

    return {
      title: resolveConversationTitle({ sessionId, messages }, t),
      preview: (lastContent || lastUser || t("be_memoryManager.sessionPreviewEmpty")).slice(0, 200),
    };
  }

  private summaryVersion(sessionId: string): string | undefined {
    const locale = getLocale();
    if (!isLocaleMessagesLoaded(locale)) return undefined;
    const version = fileVersion(join(this.sessionsDir, `${sessionId}.jsonl`));
    if (version) return `${locale}:${version}`;
  }

  private readEndsForList(sessionId: string): unknown[] | null {
    try {
      return readListRows(join(this.sessionsDir, `${sessionId}.jsonl`), (row) => this.normalizeStoredOutputCapture(sessionId, row));
    } catch {
      // The full read decides what a missing, changing or unreadable transcript shows.
      return null;
    }
  }

  private readSessionSummary(sessionId: string, size: number, hasCheckpoints: boolean, readMetadata?: MetadataReader): SessionSummary {
    const version = this.summaryVersion(sessionId);
    const cached = this.sessionSummaries.get(sessionId);
    // Only a user row in the transcript rules out checkpoint recovery. A live
    // journal can precede its file, and an orphan can change independently.
    const settled = !this.isTurnJournalLive(sessionId)
      && !fileVersion(turnInflightPath(this.sessionsDir, sessionId));
    if (settled && cached && cached.version === version && (!hasCheckpoints || cached.hasUser)) return cached;
    this.sessionSummaries.delete(sessionId);
    const ends = version && settled && size >= MIN_LIST_ROWS_BYTES ? this.readEndsForList(sessionId) : null;
    if (version && ends && version === this.summaryVersion(sessionId)) {
      const summary = this.deriveSessionSummary(sessionId, ends);
      // The naming row is a user row, so no checkpoint can add to this transcript.
      this.sessionSummaries.set(sessionId, { version, ...summary, hasUser: true });
      return summary;
    }
    const loaded = this.loadSessionWithSource(sessionId, readMetadata);
    const summary = this.deriveSessionSummary(sessionId, loaded?.messages ?? null);
    // Recovery inputs can appear and disappear entirely within a single load.
    if (loaded?.transcriptOnly && version && version === this.summaryVersion(sessionId)) {
      const hasUser = loaded.messages.some(isRenderableUserRecord);
      if (hasUser || !hasCheckpoints) this.sessionSummaries.set(sessionId, { version, ...summary, hasUser });
    }
    return summary;
  }
}
