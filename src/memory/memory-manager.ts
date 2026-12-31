import { closeSync, existsSync, fstatSync, readFileSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { errorMessage } from "../shared/error-message.js";
import { randomUUID } from "node:crypto";
import { join, resolve, basename } from "node:path";
import { isValidSessionId } from "../shared/session-id.js";
import { isMissingPathError, PRIVATE_DIR_MODE } from "../lib/atomic-file.js";
import { writeAuthorityFileAtomicAtPath } from "../main/storage/feature-namespace.js";
import { AVE_HOME_TRUST_MANIFEST_NAME } from "../shared/windows-home-boundary.js";
import { bindAveHomeFilesSync, openReadOnlyFileSync, replaceAveHomeAuthorityFileIfAsync, withAveHomeAuthorityLock } from "../shared/ave-home-authority.js";
import {
  assertAveHomeInputWritable,
  AveHomeInputSizeLimitError,
  aveHomeMemoryNoteProvenance,
  completeAveHomeMemoryNoteReadmission,
  forgetAveHomeInputSync,
  isAveHomeMemoryNoteReadmissionDue,
  readAveHomeInputSync,
  writeAveHomeInputFileSync,
} from "../shared/ave-home-trust.js";
import { isMemoryNoteFilename } from "../shared/memory-note-name.js";
import { createLogger } from "../lib/logger.js";
import {
  WindowsAveHomeDaclRefusedError,
  AGENTS_DOC_NAME,
  aveHome,
} from "../shared/ave-home.js";
import { t, translate } from "../i18n/index.js";
import { SUPPORTED_LOCALES } from "../i18n/locale.js";
import type { AgentsMdReadResult, AgentsMdSaveResult } from "../shared/agents-md-contract.js";
import { agentsMdEditorDocument, readAgentsMdSnapshot, restoreAgentsMdLineEndings, writeAgentsMdSnapshot } from "../shared/agents-md-store.js";
import { inspectAgentsMarkers } from "../shared/managed-agents-markers.js";
import { projectRootEquals, projectRootKey } from "../shared/project-identity.js";
import { discoverProjectAgentsMd, type ProjectAgentsMd } from "./project-agents-md.js";
import { budgetTokens } from "../shared/token-estimate.js";
import { isRecord } from "../shared/is-record.js";
import { escapeRegExp } from "../shared/escape-reg-exp.js";
import { isSafeStructuralId } from "../shared/dlp-safe-id.js";
import { UUID_PATTERN } from "../shared/uuid.js";
import { IdleWorkLog } from "./idle-work-log.js";
import { MemoryHistory, historyText, type MemoryHistoryActor, type MemoryHistoryRead } from "./memory-history.js";
import { SHA256_HEX } from "../lib/hex-digest-equal.js";
import {
  SessionRepository,
  getFileMtimeMs,
  readdirIfPresent,
  unlinkIfPresent,
  MAX_PROJECT_ROOT_CHARS,
  MAX_PROJECT_NAME_CHARS,
  sha256Text,
  normalizeMetadataString,
  type FileSnapshot,
  type SessionNamespace,
} from "./session-repository.js";
import { MemoryIndexUnavailableError, MemoryRetrievalIndex, type IndexedNote, type IndexedNoteMeta, type RankOptions } from "./retrieval/memory-retrieval-index.js";
import { createTextNormalizer, DEFAULT_TEXT_NORMALIZER_ID } from "./retrieval/text-normalizer.js";
import type { MemoryEmbeddingsOption } from "./retrieval/embedding-provider.js";


const log = createLogger("memory");

/** Identity and change stamp of one file, or "absent"; nanosecond times so two writes within a millisecond still differ. */
function fileSignature(path: string): string {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    if (isMissingPathError(error)) return "absent";
    throw error;
  }
}

/** A home document (AGENTS.md, user-preferences.md, memories/MEMORY.md) is read as one verified buffer: one
 * pending review in the home content trust manifest is not injected and reads as absent. Other paths read as before. */
function readHomeDocIfPresent(path: string, requireRegularFile = false): string | null {
  const input = readAveHomeInputSync(path, { requireRegularFile });
  return input.status === "trusted" ? input.bytes.toString("utf-8") : null;
}

/** Every whole-file write of a home document is recorded in the trust manifest; a write over one pending review is refused. */
function writeHomeDocSync(path: string, content: string): void {
  writeAveHomeInputFileSync(path, content, "utf-8");
}

/** The bound authority checks the home. Also re-admit the document itself after any lock delay:
 * a newly untrusted document must not compare equal to an absent one. */
function replaceHomeDoc(path: string, content: string, current: () => boolean = () => true): Promise<boolean> {
  return replaceAveHomeAuthorityFileIfAsync(path, content, () => {
    assertAveHomeInputWritable(path);
    return current();
  });
}

function readUtf8FileSnapshotIfPresent(path: string, maxBytes = Number.POSITIVE_INFINITY): FileSnapshot | null {
  let fd: number | null = null;
  try {
    fd = openReadOnlyFileSync(path);
    const stat = fstatSync(fd);
    if (stat.size > maxBytes) {
      return { content: "", mtime: stat.mtime, mtimeMs: stat.mtimeMs, size: stat.size, tooLarge: true };
    }
    return {
      content: readFileSync(fd, "utf-8"),
      mtime: stat.mtime,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      tooLarge: false,
    };
  } catch (err) {
    if (isMissingPathError(err)) return null;
    throw err;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** A note held out of prompts and recall: no provenance entry matches its bytes (owner decision 2026-12-21). */
export interface HeldOutMemoryNote {
  filename: string;
  /** Masked and bounded, like a history title. */
  title: string;
}

export interface MemoryNoteReadmission {
  readmitted: number;
  heldOut: HeldOutMemoryNote[];
}

export interface MemoryManagerOptions {
  aveDir?: string;
  createSessionRepository?: (aveDir: string) => SessionRepository;
  /** Retrieval settings; embeddings are off unless `embeddings.isEnabled()` is true, and then load lazily. */
  retrieval?: { embeddings?: MemoryEmbeddingsOption };
}

export interface NoteEntry {
  filename: string;
  title: string;
  content: string;
  updatedAt?: string;
  excerpt?: string;
  projectRoot?: string;
  projectName?: string;
  id?: string;
  kind?: MemoryKind;
  state?: MemoryState;
  source?: MemorySourceKind;
  createdAt?: string;
  confirmedAt?: string;
  expiresAt?: string;
  pinned?: boolean;
  derivation?: MemoryDerivationV1;
  capture?: MemoryCaptureV1;
  origin?: MemoryOriginV1;
}

export interface ProjectScopedMemoryOptions {
  projectRoot?: string;
  projectName?: string;
  includeUnscoped?: boolean;
}

export type MemoryKind = "preference" | "constraint" | "fact" | "goal" | "reference" | "note";

/** One lifecycle: every saved memory is active at once (owner decision 2026-11-04); a stored "candidate" no longer decodes. */
type MemoryState = "active";

/** Provenance is recorded so later lifecycle policy can distinguish imports from direct user intent. */
export type MemorySourceKind = "user" | "assistant" | "import" | "capture";

type MemoryCaptureTrigger = "automatic" | "explicit";

export type MemoryScope =
  | { type: "global" }
  | { type: "project"; projectRoot: string; projectName?: string };

interface MemoryDerivationV1 {
  v: 1;
  type: "consolidated-overview";
  sourceFingerprint: string;
  generatedAt: string;
}

interface MemoryCaptureV1 {
  v: 1;
  method: "llm-refined";
  trigger: MemoryCaptureTrigger;
  sourceDigest: string;
  capturedAt: string;
}

/**
 * Where a memory was learned: the conversation and, when known, the user row that opened the turn. Ids only; the quote is
 * read from the session at display time so the memory store never duplicates conversation text. `store` is recorded where
 * the writer knows it structurally; a reader resolves a missing store by probing main, side-chat, then sub-agent sessions.
 * A save with no conversation behind it has no origin. Kept separate from `capture` because assistant writes carry no capture block.
 */
export interface MemoryOriginV1 {
  v: 1;
  sessionId: string;
  messageId?: string;
  store?: SessionNamespace;
}

export interface MemoryConsolidationSnapshot {
  scope: MemoryScope;
  sources: readonly NoteEntry[];
  sourceFingerprint: string;
}

export type MemoryConsolidationUpsertResult =
  | { status: "updated"; entry: NoteEntry }
  | { status: "sources-changed" | "empty" };

export interface MemoryMetadataV1 {
  v: 1;
  id: string;
  scope: MemoryScope;
  kind: MemoryKind;
  state: MemoryState;
  source: MemorySourceKind;
  createdAt: string;
  confirmedAt?: string;
  expiresAt?: string;
  pinned?: true;
  derivation?: MemoryDerivationV1;
  capture?: MemoryCaptureV1;
  origin?: MemoryOriginV1;
}

// Omitted projectRoot explicitly selects global long-term memory.
export interface MemorySaveOptions extends ProjectScopedMemoryOptions {
  kind?: MemoryKind;
  source?: MemorySourceKind;
  confirmedAt?: string;
  expiresAt?: string;
  pinned?: boolean;
  capture?: MemoryCaptureV1;
  origin?: MemoryOriginV1;
}

export interface MemorySaveResult {
  op: "created" | "updated";
  entry: NoteEntry;
  /** sha256 of the bytes this save wrote; an undo acts only while the file still holds them. */
  fileDigest: string;
  /** For an update, the file's bytes before it, so an undo can put them back. */
  priorContent?: string;
}

/** What a delete removed: the file's bytes, so an undo can write them back, and the memory they held. */
export interface MemoryDeleteResult {
  /** Null when there was no file. */
  priorContent: string | null;
  /** The removed memory as it was listed; absent when there was no file. */
  entry?: NoteEntry;
}

/** Why a memory left the active set. Retirement moves the file to the retired area; the text is never destroyed. */
export interface MemoryRetirementProvenance {
  reason: string;
  /** "memory-manager" for a model decision the host validated; "expired" for a passed `expiresAt`. */
  decidedBy: "memory-manager" | "expired";
  /** The active memory that replaces this one, when there is one. */
  supersededBy?: string;
}

export interface MemoryRetireResult {
  entry: NoteEntry;
  /** The retired copy's file name inside the retired area; a restore names it. */
  retiredFile: string;
}

export const RETIRED_MEMORY_DIR = "retired";
const MAX_RETIREMENT_REASON_CHARS = 300;
/** The lifecycle pass cadence per scope; not a note (no `.md`), so it is outside note provenance. */
const LIFECYCLE_STATE_FILE = "lifecycle-state.json";
const MAX_LIFECYCLE_RUN_SCOPES = 64;

function lifecycleScopeKey(options: ProjectScopedMemoryOptions): string {
  return options.projectRoot ? `project:${projectRootKey(options.projectRoot)}` : "global";
}

/** A retired copy is named `<14-digit stamp>-<first 8 id chars>-<original filename>`. */
const RETIRED_FILE_PATTERN = /^\d{14}-[0-9a-f]{8}-(.+)$/;
/** The memory panel lists at most this many retired memories, newest first. */
const MAX_LISTED_RETIRED_MEMORIES = 50;

/** A retired memory cannot come back because its file name or title is in use again; the user renames or removes that one first. */
export class RetiredMemoryConflictError extends Error {
  constructor() {
    super("restoreRetiredMemory: title-conflict");
    this.name = "RetiredMemoryConflictError";
  }
}

/** One retired memory as the memory panel lists it: a masked title and why it left, never its text. */
export interface RetiredMemorySummary {
  /** The retired copy's file name inside the retired area; the restore request names it. */
  retiredFile: string;
  id: string;
  title: string;
  scope: "global" | "project";
  retiredAt?: string;
  reason?: string;
  decidedBy?: "memory-manager" | "expired";
}

/**
 * A managed rewrite chosen by the memory manager model. The host applies it only to the bytes the model was shown: a note that was
 * edited, pinned or replaced since the decision is refused, so a rewrite never drops text the model did not see.
 */
export interface ManagedMemoryRewrite {
  /** The visible note text (`# title` and body) exactly as it was when the decision was requested. */
  expectedContent: string;
}

export interface MemoryReadOptions extends ProjectScopedMemoryOptions {
  scope?: "all" | "global";
}

export interface MemorySelectionOptions extends ProjectScopedMemoryOptions {
  tokenBudget?: number;
  maxEntries?: number;
  /** Earlier turns of the conversation, oldest first; relevance is judged from the last two plus the query. */
  previousTurns?: readonly string[];
}

/** The text a turn's memory selection is judged from: the current message and the conversation's earlier turns. */
export interface MemoryTurnQuery {
  text: string;
  /** Earlier turns, oldest first; the selection uses the last two. */
  previousTurns: readonly string[];
}

export interface MemorySelection {
  entries: NoteEntry[];
  context: string;
  usedTokens: number;
}

export interface MemoryIndexSectionsPatch {
  urgentMemory?: string;
  references?: string;
}

export type CheckpointTrigger = "auto-compact" | "manual";

const MEMORY_MARKER = "<!-- ave:kind=memory -->";
const MEMORY_PROJECT_ROOT_PREFIX = "<!-- ave:project-root:";
const MEMORY_PROJECT_NAME_PREFIX = "<!-- ave:project-name:";
const MEMORY_METADATA_PREFIX = "<!-- ave:memory-meta:";
const MEMORY_METADATA_SUFFIX = " -->";
const MAX_MANAGED_MEMORY_FILE_BYTES = 64 * 1024;
// Legacy notes retain a larger bounded read ceiling; managed notes still fail closed at their own cap.
const MAX_LEGACY_MEMORY_FILE_BYTES = 512 * 1024;
const DEFAULT_MEMORY_SELECTION_TOKEN_BUDGET = 1_000;
const DEFAULT_MEMORY_SELECTION_MAX_ENTRIES = 6;
const MAX_PROMPT_MEMORY_INDEX_TOKENS = 400;
const MAX_PROMPT_USER_PREFERENCES_TOKENS = 600;
const MAX_MEMORY_SELECTION_ENTRY_TOKENS = 320;
const MAX_MANAGED_MEMORY_TITLE_CHARS = 120;
const MAX_MANAGED_MEMORY_CONTENT_CHARS = 8_000;
const MAX_CONSOLIDATION_SOURCE_NOTES = 16;
const MAX_PROMPT_LONG_TERM_MEMORY_OVERVIEW_TOKENS = 400;
const MAX_PROMPT_LONG_TERM_MEMORY_OVERVIEW_SCOPE_TOKENS = 190;
export const MEMORY_KINDS: ReadonlySet<MemoryKind> = new Set<MemoryKind>([
  "preference", "constraint", "fact", "goal", "reference", "note",
]);
export const MAX_MEMORY_SOURCE_CHARS = 4_000;
const MEMORY_STATES = new Set<MemoryState>(["active"]);
// Invisible text that can hide instructions from the user who reads the memory.
const MEMORY_INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
const MEMORY_CAPTURE_TRIGGERS = new Set<MemoryCaptureTrigger>(["automatic", "explicit"]);
const MEMORY_SOURCES = new Set<MemorySourceKind>(["user", "assistant", "import", "capture"]);

function getDefaultMemoryIndex(): string {
  return t("be_memoryManager.defaultMemoryIndex");
}

/** The requesting conversation's id for a history row, when it is a valid session id. */
function historySession(requestedIn: { sessionId?: string } | undefined): { sessionId?: string } {
  const sessionId = requestedIn?.sessionId;
  return sessionId !== undefined && isValidSessionId(sessionId) ? { sessionId } : {};
}

interface ParsedMemoryNote {
  content: string;
  metadata?: MemoryMetadataV1;
  legacyProject: ProjectScopedMemoryOptions;
  /** A v1-looking header that cannot be validated must never fall back to global legacy scope. */
  invalidMetadata: boolean;
}

function isValidMemoryTimestamp(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= 64
    && /^\d{4}-\d{2}-\d{2}T/.test(value)
    && Number.isFinite(Date.parse(value));
}

function normalizeMemoryCapture(value: unknown): MemoryCaptureV1 | null {
  if (
    !isRecord(value)
    || value.v !== 1
    || value.method !== "llm-refined"
    || !MEMORY_CAPTURE_TRIGGERS.has(value.trigger as MemoryCaptureTrigger)
    || typeof value.sourceDigest !== "string"
    || !isValidMemoryTimestamp(value.capturedAt)
  ) {
    return null;
  }
  // Normalize caller digests to the host's strict lowercase provenance shape.
  const sourceDigest = value.sourceDigest.toLowerCase();
  if (!SHA256_HEX.test(sourceDigest)) return null;
  return {
    v: 1,
    method: "llm-refined",
    trigger: value.trigger as MemoryCaptureTrigger,
    sourceDigest,
    capturedAt: value.capturedAt,
  };
}

const SESSION_NAMESPACES = new Set<SessionNamespace>(["main", "side-chat", "subagent"]);

// Strict: an origin with an unknown key or a malformed id is invalid, never trimmed into a valid one.
function normalizeMemoryOrigin(value: unknown): MemoryOriginV1 | null {
  if (!isRecord(value) || value.v !== 1 || !isValidSessionId(value.sessionId)) return null;
  for (const key of Object.keys(value)) {
    if (key !== "v" && key !== "sessionId" && key !== "messageId" && key !== "store") return null;
  }
  if (value.messageId !== undefined && !isSafeStructuralId(value.messageId)) return null;
  if (value.store !== undefined && !SESSION_NAMESPACES.has(value.store as SessionNamespace)) return null;
  return {
    v: 1,
    sessionId: value.sessionId,
    ...(value.messageId !== undefined ? { messageId: value.messageId as string } : {}),
    ...(value.store !== undefined ? { store: value.store as SessionNamespace } : {}),
  };
}

// Capture provenance belongs only to its owning write path; manual records cannot impersonate reviewed captures.
function hasValidCaptureSourceCombination(
  source: MemorySourceKind,
  capture: MemoryCaptureV1 | undefined,
  derivation?: MemoryDerivationV1,
): boolean {
  if (capture && derivation) return false;
  if (!capture) return source !== "capture";
  return capture.trigger === "automatic"
    ? source === "capture"
    : source === "user";
}

function decodeMemoryMetadata(encoded: string): MemoryMetadataV1 | null {
  if (!/^[A-Za-z0-9_-]{1,8192}$/.test(encoded)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8"));
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1 || !UUID_PATTERN.test(String(raw.id ?? ""))) return null;
  if (!MEMORY_KINDS.has(raw.kind as MemoryKind) || !MEMORY_STATES.has(raw.state as MemoryState)) return null;
  if (!MEMORY_SOURCES.has(raw.source as MemorySourceKind) || !isValidMemoryTimestamp(raw.createdAt)) return null;
  if (raw.confirmedAt !== undefined && !isValidMemoryTimestamp(raw.confirmedAt)) return null;
  if (raw.expiresAt !== undefined && !isValidMemoryTimestamp(raw.expiresAt)) return null;
  if (raw.pinned !== undefined && raw.pinned !== true) return null;
  if (!isRecord(raw.scope)) return null;

  let derivation: MemoryDerivationV1 | undefined;
  if (raw.derivation !== undefined) {
    if (
      !isRecord(raw.derivation)
      || raw.derivation.v !== 1
      || raw.derivation.type !== "consolidated-overview"
      || typeof raw.derivation.sourceFingerprint !== "string"
      || !isValidMemoryTimestamp(raw.derivation.generatedAt)
    ) {
      return null;
    }
    // Normalize persisted frontmatter before strict validation.
    const sourceFingerprint = raw.derivation.sourceFingerprint.toLowerCase();
    if (!SHA256_HEX.test(sourceFingerprint)) return null;
    derivation = {
      v: 1,
      type: "consolidated-overview",
      sourceFingerprint,
      generatedAt: raw.derivation.generatedAt,
    };
  }

  const decodedCapture = raw.capture === undefined ? undefined : normalizeMemoryCapture(raw.capture);
  if (raw.capture !== undefined && !decodedCapture) return null;
  const capture = decodedCapture ?? undefined;
  if (!hasValidCaptureSourceCombination(raw.source as MemorySourceKind, capture, derivation)) return null;
  const origin = raw.origin === undefined ? undefined : normalizeMemoryOrigin(raw.origin);
  if (origin === null) return null;

  let scope: MemoryScope;
  if (raw.scope.type === "global") {
    scope = { type: "global" };
  } else if (raw.scope.type === "project") {
    const projectRoot = normalizeMetadataString(raw.scope.projectRoot, MAX_PROJECT_ROOT_CHARS);
    const projectName = normalizeMetadataString(raw.scope.projectName, MAX_PROJECT_NAME_CHARS);
    if (!projectRoot || (typeof raw.scope.projectRoot === "string" && raw.scope.projectRoot.trim().length > MAX_PROJECT_ROOT_CHARS)) {
      return null;
    }
    if (typeof raw.scope.projectName === "string" && raw.scope.projectName.trim().length > MAX_PROJECT_NAME_CHARS) return null;
    scope = { type: "project", projectRoot, ...(projectName ? { projectName } : {}) };
  } else {
    return null;
  }

  return {
    v: 1,
    id: raw.id as string,
    scope,
    kind: raw.kind as MemoryKind,
    state: raw.state as MemoryState,
    source: raw.source as MemorySourceKind,
    createdAt: raw.createdAt as string,
    ...(raw.confirmedAt ? { confirmedAt: raw.confirmedAt as string } : {}),
    ...(raw.expiresAt ? { expiresAt: raw.expiresAt as string } : {}),
    ...(raw.pinned === true ? { pinned: true } : {}),
    ...(derivation ? { derivation } : {}),
    ...(capture ? { capture } : {}),
    ...(origin ? { origin } : {}),
  };
}

function encodeMemoryMetadata(metadata: MemoryMetadataV1): string {
  return Buffer.from(JSON.stringify(metadata), "utf-8").toString("base64url");
}

function noteIsExpired(note: Pick<NoteEntry, "expiresAt">, now = Date.now()): boolean {
  return note.expiresAt !== undefined && Date.parse(note.expiresAt) <= now;
}

function memoryTextTerms(query: string): string[] {
  const terms = query.normalize("NFKC").toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
  return Array.from(new Set(terms)).slice(0, 16);
}

function truncateTextToTokenBudget(value: string, tokenBudget: number): string {
  if (tokenBudget <= 0 || value.trim() === "") return "";
  const cost = budgetTokens(value);
  if (cost <= tokenBudget) return value;
  const targetChars = Math.max(48, Math.floor(value.length * tokenBudget / cost) - 1);
  return `${value.slice(0, targetChars).trimEnd()}…`;
}

// Require every prompt-memory reader; absent wiring must fail instead of masquerading as empty memory.
export interface PromptMemorySource {
  getAgentsMd(): string;
  getProjectAgentsMd(projectRoot: string, folderOnly?: boolean): ProjectAgentsMd;
  getPromptUserPreferences(): string;
  getPromptMemoryIndex(options?: { omitEmptyTemplate?: boolean }): string;
  getPromptLongTermMemoryOverview(options?: ProjectScopedMemoryOptions): string;
  selectRelevantMemories(query: string, options?: MemorySelectionOptions): MemorySelection;
  /** Async work a selection for this query can use (the query vector when embeddings are on); a no-op otherwise. */
  prepareMemoryQuery(query: string, options?: Pick<MemorySelectionOptions, "previousTurns">, signal?: AbortSignal): Promise<void>;
  /** Grows whenever memory text leaves the store or a user rewrites it; prompt snapshots taken before it are stale. */
  getPromptMemoryRemovalGeneration?(): number;
}

export class MemoryManager implements PromptMemorySource {
  private readonly aveDir: string;
  private readonly memoryDir: string;
  private readonly files: ReturnType<typeof bindAveHomeFilesSync>;
  readonly sessions: SessionRepository;
  /** What idle maintenance changed, and which sources it already handled. */
  readonly idleWork: IdleWorkLog;
  private readonly history: MemoryHistory;
  private readonly retrieval: MemoryRetrievalIndex;
  private persistentContextWatchers: FSWatcher[] = [];
  private persistentContextReloadTimer: ReturnType<typeof setTimeout> | undefined;
  private persistentContextPollTimer: ReturnType<typeof setInterval> | undefined;
  private persistentContextFileState = new Map<string, number>();

  /** The last reason the query vector was unavailable, so a recurring reason is logged once. */
  private queryEmbeddingFailure: string | undefined;
  private agentsMd: string = "";
  private promptMemoryRemovalGeneration = 0;
  private memoryIndex: string = "";
  private userPreferences: string = "";

  constructor(options?: MemoryManagerOptions) {
    this.aveDir = resolve(options?.aveDir ?? aveHome());
    this.memoryDir = join(this.aveDir, "memories");
    this.history = new MemoryHistory(this.memoryDir);
    this.idleWork = new IdleWorkLog(this.memoryDir);
    this.files = bindAveHomeFilesSync(this.aveDir);
    this.retrieval = new MemoryRetrievalIndex({
      dbPath: join(this.aveDir, "search", "memory-index.db"),
      memoryDir: this.memoryDir,
      ensureDir: (dir) => { this.files.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE }); },
      normalizer: createTextNormalizer(DEFAULT_TEXT_NORMALIZER_ID),
      isNoteFilename: isMemoryNoteFilename,
      readNote: (filename) => this.readIndexedNote(filename),
      admissionSignature: () => fileSignature(join(this.aveDir, "config", AVE_HOME_TRUST_MANIFEST_NAME)),
      ...(options?.retrieval?.embeddings ? { embeddings: options.retrieval.embeddings } : {}),
    });
    this.preparePromptMemory(() => {
      this.files.mkdir(this.aveDir, { recursive: true });
      this.migrateLegacyDirectory("memory", "memories");
      this.files.mkdir(this.memoryDir, { recursive: true });
    });
    const createSessionRepository = options?.createSessionRepository;
    this.sessions = createSessionRepository === undefined
      ? new SessionRepository({ aveDir: this.aveDir })
      : createSessionRepository(this.aveDir);
    this.preparePromptMemory(() => this.ensureStructure());
  }

  private preparePromptMemory(work: () => void): void {
    try {
      work();
    } catch (error) {
      if (!(error instanceof WindowsAveHomeDaclRefusedError)) throw error;
      log.warn({ reason: error.reason }, "Prompt memory setup was withheld");
    }
  }

  load(): void {
    this.agentsMd = this.readFile(AGENTS_DOC_NAME);
    this.memoryIndex = this.readMemoryIndex();
    this.userPreferences = this.readFile("user-preferences.md");
  }

  startPersistentContextWatcher(): void {
    if (this.persistentContextWatchers.length > 0 || this.persistentContextPollTimer !== undefined) return;
    this.snapshotPersistentContextFiles();
    this.watchDirectoryForPersistentContext(
      this.aveDir,
      new Set([AGENTS_DOC_NAME, "user-preferences.md"]),
    );
    this.watchDirectoryForPersistentContext(this.memoryDir, new Set(["MEMORY.md"]));
    this.startPersistentContextPoller();
  }

  stopPersistentContextWatcher(): void {
    if (this.persistentContextReloadTimer !== undefined) {
      clearTimeout(this.persistentContextReloadTimer);
      this.persistentContextReloadTimer = undefined;
    }
    if (this.persistentContextPollTimer !== undefined) {
      clearInterval(this.persistentContextPollTimer);
      this.persistentContextPollTimer = undefined;
    }
    for (const watcher of this.persistentContextWatchers) {
      try {
        watcher.close();
      } catch {
      }
    }
    this.persistentContextWatchers = [];
    this.persistentContextFileState.clear();
  }

  getAgentsMd(): string {
    return this.agentsMd;
  }

  getPromptMemoryRemovalGeneration(): number {
    return this.promptMemoryRemovalGeneration;
  }

  private projectAgentsMdCache: { root: string; folderOnly: boolean; sig: string; value: ProjectAgentsMd } | null = null;

  // Revalidate every candidate and imported path, including absent files, so newly created instructions invalidate the cache.
  getProjectAgentsMd(projectRoot: string, folderOnly = false): ProjectAgentsMd {
    const root = resolve(projectRoot);
    if (process.platform === "win32") return discoverProjectAgentsMd(root, { folderOnly });
    const cached = this.projectAgentsMdCache;
    if (cached && cached.root === root && cached.folderOnly === folderOnly && cached.sig === this.projectAgentsMdSignature(cached.value)) {
      return cached.value;
    }
    const value = discoverProjectAgentsMd(root, { folderOnly });
    this.projectAgentsMdCache = { root, folderOnly, sig: this.projectAgentsMdSignature(value), value };
    return value;
  }

  private projectAgentsMdSignature(value: ProjectAgentsMd): string {
    return value.watchedPaths.map((path) => getFileMtimeMs(path)).join(",");
  }

  getMemoryIndex(options: ProjectScopedMemoryOptions = {}): string {
    if (options.projectRoot) return "";
    return this.memoryIndex;
  }

  // Saved-memory links are navigation metadata, not prompt content; inject selected note bodies separately.
  getPromptMemoryIndex(options?: { omitEmptyTemplate?: boolean }): string {
    const index = this.withoutSavedMemoryIndexEntries(this.memoryIndex);
    // A profile may have changed language since its initial index was written. Match the
    // whole visible template before truncating so even a trailing user note is retained.
    if (options?.omitEmptyTemplate && SUPPORTED_LOCALES.some(locale =>
      index === this.withoutSavedMemoryIndexEntries(translate(locale, "be_memoryManager.defaultMemoryIndex")))) return "";
    return truncateTextToTokenBudget(index, MAX_PROMPT_MEMORY_INDEX_TOKENS);
  }

  getUserPreferences(): string {
    return this.userPreferences;
  }

  getPromptUserPreferences(): string {
    return truncateTextToTokenBudget(this.userPreferences, MAX_PROMPT_USER_PREFERENCES_TOKENS);
  }

  // Snapshots contain exactly one scope; callers needing global and project notes must request each explicitly.
  getConsolidationSnapshot(options: ProjectScopedMemoryOptions = {}): MemoryConsolidationSnapshot {
    return this.getConsolidationSnapshotForScope(this.consolidationScopeFromOptions(options));
  }

  // Suppress derived overviews when their bounded source fingerprint is stale.
  getConsolidatedMemoryOverview(snapshot: MemoryConsolidationSnapshot): NoteEntry | undefined {
    if (!this.isValidConsolidationSnapshot(snapshot)) return undefined;
    const current = this.getConsolidationSnapshotForScope(snapshot.scope);
    if (current.sources.length === 0 || current.sourceFingerprint !== snapshot.sourceFingerprint) {
      return undefined;
    }
    const overview = this.findConsolidatedMemoryOverview(snapshot.scope);
    return overview?.derivation?.sourceFingerprint === snapshot.sourceFingerprint
      ? overview
      : undefined;
  }

  // Derived summaries enter prompts only through their bounded overview section, never ordinary note selection.
  getPromptLongTermMemoryOverview(options: ProjectScopedMemoryOptions = {}): string {
    const globalSnapshot = this.getConsolidationSnapshot();
    const projectSnapshot = this.getConsolidationSnapshot(options);
    const globalOverview = this.getConsolidatedMemoryOverview(globalSnapshot);
    const globalSection = globalOverview
      ? `### ${globalOverview.title}\n${this.memoryBodyForPrompt(globalOverview)}`
      : "";

    // Without a project only the global overview applies; a project (the default one included) splits the budget fairly.
    if (projectSnapshot.scope.type !== "project") {
      return truncateTextToTokenBudget(globalSection, MAX_PROMPT_LONG_TERM_MEMORY_OVERVIEW_TOKENS);
    }
    const projectOverview = this.getConsolidatedMemoryOverview(projectSnapshot);
    const projectSection = projectOverview
      ? `### ${projectOverview.title}\n${this.memoryBodyForPrompt(projectOverview)}`
      : "";
    if (!globalSection || !projectSection) {
      return truncateTextToTokenBudget(
        globalSection || projectSection,
        MAX_PROMPT_LONG_TERM_MEMORY_OVERVIEW_TOKENS,
      );
    }
    return [
      truncateTextToTokenBudget(globalSection, MAX_PROMPT_LONG_TERM_MEMORY_OVERVIEW_SCOPE_TOKENS),
      truncateTextToTokenBudget(projectSection, MAX_PROMPT_LONG_TERM_MEMORY_OVERVIEW_SCOPE_TOKENS),
    ].join("\n\n---\n\n");
  }

  // Recheck source fingerprints under the index lock before committing generated overviews.
  // Derived overviews get no change-history rows on purpose: they are host-regenerated summaries, not user memories.
  async upsertConsolidatedMemoryIfUnchanged(
    snapshot: MemoryConsolidationSnapshot,
    content: string,
  ): Promise<MemoryConsolidationUpsertResult> {
    if (!this.isValidConsolidationSnapshot(snapshot)) {
      throw new Error("upsertConsolidatedMemoryIfUnchanged: invalid snapshot");
    }
    const title = this.consolidatedOverviewTitle(snapshot.scope);
    const input = this.assertManagedMemoryInput(title, content);
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let result: MemoryConsolidationUpsertResult = { status: "sources-changed" };
    let written: string | undefined;

    await withAveHomeAuthorityLock(indexPath, async () => {
      const current = this.getConsolidationSnapshotForScope(snapshot.scope);
      if (current.sources.length === 0) {
        result = { status: "empty" };
        return;
      }
      if (current.sourceFingerprint !== snapshot.sourceFingerprint) return;

      const existing = this.findConsolidatedMemoryOverview(snapshot.scope);
      const now = new Date().toISOString();
      const metadata: MemoryMetadataV1 = {
        v: 1,
        id: existing?.id ?? randomUUID(),
        scope: snapshot.scope,
        kind: "reference",
        state: "active",
        source: "assistant",
        createdAt: existing?.createdAt ?? now,
        confirmedAt: now,
        derivation: {
          v: 1,
          type: "consolidated-overview",
          sourceFingerprint: snapshot.sourceFingerprint,
          generatedAt: now,
        },
      };
      const filename = existing?.filename ?? this.allocateMemoryFilename(input.title, metadata.id);
      const visibleContent = `# ${input.title}\n\n${input.content}\n`;
      const storedContent = [
        MEMORY_MARKER,
        `${MEMORY_METADATA_PREFIX}${encodeMemoryMetadata(metadata)}${MEMORY_METADATA_SUFFIX}`,
        visibleContent,
      ].join("\n");
      this.writeNote(join(this.memoryDir, filename), storedContent);
      written = filename;
      // Keep generated overviews out of navigation indexes and ordinary memory selection.
      await this.removeMemoryIndexEntryLocked(filename, indexPath);
      result = {
        status: "updated",
        entry: this.entryFromMemoryMetadata(filename, input.title, visibleContent, metadata, now),
      };
    });

    this.memoryIndex = this.readMemoryIndex();
    if (written !== undefined) this.memoryNoteChanged(written);
    return result;
  }

  /** Take back one generated overview. "changed" when a newer one replaced it; the source notes are never touched. */
  async discardConsolidatedOverview(options: ProjectScopedMemoryOptions, generatedAt: string): Promise<"discarded" | "changed"> {
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let removed: string | undefined;
    await withAveHomeAuthorityLock(indexPath, async () => {
      const overview = this.findConsolidatedMemoryOverview(this.consolidationScopeFromOptions(options));
      if (overview?.derivation?.generatedAt !== generatedAt) return;
      this.removeNote(join(this.memoryDir, overview.filename));
      removed = overview.filename;
    });
    if (removed === undefined) return "changed";
    // Open conversations hold the overview they started with; this makes them read it again.
    this.promptMemoryRemovalGeneration += 1;
    this.memoryNoteChanged(removed);
    return "discarded";
  }

  listMemoryEntries(options: MemoryReadOptions = {}): NoteEntry[] {
    return this.readMarkdownEntries(this.memoryDir, options);
  }

  /** One inventory pass; only the selected scope's notes leave the store, alongside scope counts. */
  readMemoryPanelCatalog(options: ProjectScopedMemoryOptions, defaultProjectRoot: string) {
    const entries = this.readMarkdownEntries(this.memoryDir, { includeOtherProjects: true });
    const notes = entries.filter((entry) => this.matchesMemoryRead(entry, options));
    const global = entries.filter((entry) => entry.id && !entry.projectRoot).length;
    return {
      notes,
      scopeCounts: {
        project: notes.filter((entry) => entry.projectRoot || !entry.id).length,
        global,
        defaultProject: entries.filter((entry) => entry.projectRoot
          ? projectRootEquals(entry.projectRoot, defaultProjectRoot)
          : !entry.id).length,
        defaultProjectApplicable: projectRootEquals(options.projectRoot, defaultProjectRoot),
      },
    };
  }

  readManagedMemoryAt(filename: string, id: string, options: ProjectScopedMemoryOptions): NoteEntry | undefined {
    const safeFilename = this.validateDeletableMemoryFilename(filename);
    const path = join(this.memoryDir, safeFilename);
    const snapshot = readUtf8FileSnapshotIfPresent(path, MAX_MANAGED_MEMORY_FILE_BYTES);
    if (!snapshot || snapshot.tooLarge || this.isHeldOutNote(path, snapshot.content)) return undefined;
    const parsed = this.parseMemoryNote(snapshot.content);
    if (parsed.invalidMetadata || !parsed.metadata || parsed.metadata.id !== id) return undefined;
    const title = parsed.content.match(/^#\s+([^\r\n]+)/)?.[1]?.trim() || safeFilename.replace(/\.md$/i, "");
    const entry = this.entryFromMemoryMetadata(safeFilename, title, parsed.content, parsed.metadata, snapshot.mtime.toISOString());
    return this.matchesMemoryRead(entry, options) ? entry : undefined;
  }

  watchMemoryNotes(onChange: () => void): () => void {
    const watcher = watch(this.memoryDir, { persistent: false }, (_eventType, filename) => {
      if (filename === null || filename.toLowerCase().endsWith(".md")) onChange();
    });
    watcher.on("error", onChange);
    return () => watcher.close();
  }

  // Global refresh includes unscoped legacy records but never project-scoped managed memories.
  listGlobalMemoryEntries(): NoteEntry[] {
    return this.listMemoryEntries().filter((entry) => !entry.projectRoot);
  }

  searchMemoryEntries(query: string, options: MemoryReadOptions = {}): NoteEntry[] {
    return this.searchEntries(this.listMemoryEntries(options), query);
  }

  getMemoryContext(options: ProjectScopedMemoryOptions = {}): string {
    return this.buildMarkdownContext(
      this.listMemoryEntries(options).filter((entry) => !this.isDerivedMemory(entry)),
    );
  }

  // Select active memory by request relevance instead of charging every note to every prompt.
  selectRelevantMemories(query: string, options: MemorySelectionOptions = {}): MemorySelection {
    const tokenBudget = Math.max(1, Math.min(options.tokenBudget ?? DEFAULT_MEMORY_SELECTION_TOKEN_BUDGET, 8_000));
    const maxEntries = Math.max(1, Math.min(options.maxEntries ?? DEFAULT_MEMORY_SELECTION_MAX_ENTRIES, 24));
    let ranked: Iterable<NoteEntry>;
    try {
      ranked = this.rankPromptVisibleMemories(query, options, { includeUnmatchedPinned: true, pruneWeakMatches: true });
    } catch (error) {
      if (!(error instanceof MemoryIndexUnavailableError)) throw error;
      // Fail closed: with no index there is no relevance judgement, so nothing is injected; the notes stay on disk.
      log.error({ reason: error.reason, err: error.cause }, "memory selection skipped: the retrieval index is unavailable");
      return { entries: [], context: "", usedTokens: 0 };
    }

    const selected: NoteEntry[] = [];
    const separator = "\n\n---\n\n";
    let context = "";
    let usedTokens = 0;
    // Preserve the empty context and empty separator charges on the first note.
    let remaining = tokenBudget - budgetTokens("") - budgetTokens("");
    if (remaining < 16) return { entries: selected, context, usedTokens };
    for (const entry of ranked) {
      const heading = `### ${entry.title}\n`;
      const body = this.memoryBodyForPrompt(entry);
      const fullSection = `${heading}${body}`;
      const sectionBudget = Math.min(MAX_MEMORY_SELECTION_ENTRY_TOKENS, remaining);
      // Even the lightest script costs at least one token per four UTF-16 units.
      const section = fullSection.length <= sectionBudget * 4 && budgetTokens(fullSection) <= sectionBudget
        ? fullSection
        : `${heading}${truncateTextToTokenBudget(body, sectionBudget - budgetTokens(heading))}`;
      if (section.trim() === "" || budgetTokens(section) > remaining) continue;
      // Recount the whole context: script mix and rounding are not additive.
      const next = context + (context ? separator : "") + section;
      const cost = budgetTokens(next);
      if (cost > tokenBudget) continue;
      selected.push(entry);
      context = next;
      usedTokens = cost;
      remaining = tokenBudget - usedTokens - budgetTokens(separator);
      // Advancing the ranked iterator opens and verifies another note.
      if (selected.length >= maxEntries || remaining < 16) break;
    }

    return { entries: selected, context, usedTokens };
  }

  async prepareMemoryQuery(query: string, options: Pick<MemorySelectionOptions, "previousTurns"> = {}, signal?: AbortSignal): Promise<void> {
    try {
      await this.retrieval.prepareQuery({ query, previousTurns: options.previousTurns }, signal);
      this.queryEmbeddingFailure = undefined;
    } catch (error) {
      if (signal?.aborted) throw error;
      // The embedder is an optional local model that can be missing, refused or slow; selection then ranks by BM25 alone.
      // The same reason on every turn is logged once, until it changes or a turn succeeds.
      const reason = errorMessage(error);
      if (reason === this.queryEmbeddingFailure) log.debug({ err: error }, "memory query vector unavailable again; lexical ranking only");
      else log.warn({ err: error }, "memory query vector unavailable; this turn's memory selection uses lexical ranking only");
      this.queryEmbeddingFailure = reason;
    }
  }

  /** Attach or replace the optional embeddings source after construction (boot wiring); `undefined` detaches it. */
  setMemoryEmbeddings(embeddings: MemoryEmbeddingsOption | undefined): void {
    this.retrieval.setEmbeddings(embeddings);
  }

  /**
   * With embeddings on, embed the notes that have no vector yet, in the background; the promise settles when this pass
   * ends. A failure is logged and the notes keep ranking lexically. Turns never wait for it.
   */
  startMemoryEmbeddingBackfill(): Promise<void> {
    return this.retrieval.startBackfill();
  }

  /** Stop embedding: abort the backfill and release the embeddings source's resources (its warm inference child). */
  stopMemoryEmbeddings(): void {
    this.retrieval.stopEmbeddings();
  }

  /**
   * Bring the retrieval index up to date for one note file after it was written, updated, restored or deleted. Ave's
   * own memory writers call this; another writer of `memories/*.md` should call it too (files written behind Ave's back
   * are still picked up by the next selection). A failure leaves the note write standing and is logged.
   */
  memoryNoteChanged(filename: string): void {
    try {
      this.retrieval.noteChanged(filename);
    } catch (error) {
      if (!(error instanceof MemoryIndexUnavailableError)) throw error;
      log.warn({ reason: error.reason, filename }, "memory index update failed; the next selection reconciles it from the note files");
    }
  }

  // Recall shares prompt eligibility and scoring, but unmatched pinned notes do not become search results.
  searchModelVisibleMemories(query: string, options: ProjectScopedMemoryOptions = {}): NoteEntry[] {
    if (memoryTextTerms(query).length === 0) {
      return this.listPromptVisibleMemories(options).sort((left, right) =>
        String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""))
        || left.filename.localeCompare(right.filename));
    }
    // Search keeps every substring hit of the plain matcher it replaced (part of a word, a short Korean fragment) after the ranked hits.
    const substring = { terms: memoryTextTerms(query), phrase: query.normalize("NFKC").trim().toLocaleLowerCase() };
    return [...this.rankPromptVisibleMemories(query, options, { includeUnmatchedPinned: false, pruneWeakMatches: false, substring })];
  }

  private listPromptVisibleMemories(options: ProjectScopedMemoryOptions): NoteEntry[] {
    return this.listMemoryEntries({
      projectRoot: options.projectRoot,
      projectName: options.projectName,
      includeUnscoped: options.includeUnscoped,
    }).filter((entry) => this.isPromptVisibleMemory(entry, options));
  }

  /**
   * Visible notes for the query, best first, read lazily: the retrieval index ranks from its stored metadata and only
   * the notes the caller consumes are opened. Each is re-read from disk and re-checked against the same visibility rule,
   * so a note changed since the index saw it is judged on its current file.
   */
  private rankPromptVisibleMemories(
    query: string,
    options: MemorySelectionOptions,
    policy: Pick<RankOptions, "includeUnmatchedPinned" | "pruneWeakMatches" | "substring">,
  ): Iterable<NoteEntry> {
    // Ranked eagerly, so an unavailable index throws here; read lazily, so unconsumed notes are never opened.
    const filenames = this.retrieval.rank(
      { query, previousTurns: options.previousTurns },
      {
        visible: (meta) => this.promptVisibility(meta, options),
        includeUnmatchedPinned: policy.includeUnmatchedPinned,
        pruneWeakMatches: policy.pruneWeakMatches,
        ...(policy.substring ? { substring: policy.substring } : {}),
      },
    );
    const read = (filename: string) => {
      const entry = this.readMarkdownEntry(this.memoryDir, filename);
      // Ranked but no longer readable (held out, deleted or invalid since it was indexed): drop its indexed text now.
      if (entry === null) this.memoryNoteChanged(filename);
      return entry;
    };
    const visible = (entry: NoteEntry | null): entry is NoteEntry => entry !== null && this.isPromptVisibleMemory(entry, options);
    return {
      *[Symbol.iterator]() {
        for (const filename of filenames) {
          const entry = read(filename);
          if (visible(entry)) yield entry;
        }
      },
    };
  }

  // `actor` is who is saving now; it is recorded in the change history and never inferred from stored metadata.
  // `requestedIn` is the conversation that asked for the change; the history row keeps its id only.
  async saveMemory(
    title: string,
    content: string,
    options: MemorySaveOptions,
    actor: MemoryHistoryActor,
    requestedIn?: { sessionId?: string },
    mode: "upsert" | "create" = "upsert",
  ): Promise<MemorySaveResult> {
    const input = this.assertManagedMemoryInput(title, content);
    let metadata = this.createMemoryMetadata(options);
    const visibleContent = `# ${input.title}\n\n${input.content}\n`;
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let filename = "";
    let previousBody: string | undefined;
    let priorContent: string | undefined;
    let fileDigest = "";

    await withAveHomeAuthorityLock(indexPath, async () => {
      // One save rule: within a scope, a same-title save updates the existing memory whichever path wrote it. Should two files
      // share the title, only the newest is updated; the others stay as they are for the user to view or delete.
      const existing = this.findExistingManagedMemory(input.title, metadata.scope);
      if (existing) {
        // A manager ADD must never turn into a rewrite, even if a previously
        // unseen title was taken while the reviewer or lock was pending.
        if (mode === "create") throw new Error("saveMemory: title-conflict");
        filename = existing.filename;
        metadata = this.mergeExistingMemoryMetadata(existing.metadata, metadata, options);
        const previous = readUtf8FileSnapshotIfPresent(join(this.memoryDir, filename), MAX_MANAGED_MEMORY_FILE_BYTES);
        previousBody = previous && !previous.tooLarge
          ? this.memoryBodyForPrompt({ filename, title: input.title, content: this.parseMemoryNote(previous.content).content })
          : "";
        if (previous && !previous.tooLarge) priorContent = previous.content;
      } else {
        filename = this.allocateMemoryFilename(input.title, metadata.id);
      }

      const storedContent = [
        MEMORY_MARKER,
        `${MEMORY_METADATA_PREFIX}${encodeMemoryMetadata(metadata)}${MEMORY_METADATA_SUFFIX}`,
        visibleContent,
      ].join("\n");
      this.writeNote(join(this.memoryDir, filename), storedContent);
      fileDigest = sha256Text(storedContent);
      if (metadata.scope.type === "global") {
        await this.updateMemoryIndexLocked(indexPath, filename, input.title, input.content);
      } else {
        await this.removeMemoryIndexEntryLocked(filename, indexPath);
      }
      // Recorded under the same lock as the write, as a scrub is, so another process cannot slip a row in between.
      await this.history.record({
        memoryId: metadata.id,
        op: previousBody === undefined ? "created" : "updated",
        actor,
        fields: {
          title: historyText(input.title),
          contentDigest: sha256Text(input.content),
          scope: metadata.scope.type,
        },
        ...(previousBody !== undefined ? { before: historyText(previousBody), after: historyText(input.content) } : {}),
        ...historySession(requestedIn),
      });
    });

    this.memoryIndex = this.readMemoryIndex();
    this.memoryNoteChanged(filename);
    if (previousBody !== undefined && actor === "user") this.promptMemoryRemovalGeneration += 1;
    return {
      op: previousBody === undefined ? "created" : "updated",
      entry: this.entryFromMemoryMetadata(filename, input.title, visibleContent, metadata, new Date().toISOString()),
      fileDigest,
      ...(priorContent !== undefined ? { priorContent } : {}),
    };
  }

  /**
   * Rewrite one memory by id, title included, within the caller's project or global scope. The id and origin stay;
   * provenance follows this save. `scope: "global"` moves a project memory to global (the user asked for every project).
   * A title another memory in the target scope already uses is refused.
   */
  async updateMemoryById(
    id: string,
    title: string,
    content: string,
    options: ProjectScopedMemoryOptions & {
      source: MemorySourceKind;
      kind?: MemoryKind;
      scope?: "global";
      /** Required with source "capture": an automatic capture the memory manager folded into this memory. */
      capture?: MemoryCaptureV1;
      expiresAt?: string;
      /** Set by the memory manager: the rewrite applies only to the note as the model saw it, and never to a pinned note. */
      managed?: ManagedMemoryRewrite;
    },
    actor: MemoryHistoryActor,
    requestedIn?: { sessionId?: string },
  ): Promise<MemorySaveResult> {
    const safeId = this.validateManagedMemoryId(id, "updateMemoryById");
    const input = this.assertManagedMemoryInput(title, content);
    if (!MEMORY_SOURCES.has(options.source)) throw new Error("updateMemoryById: invalid memory source");
    const capture = options.capture === undefined ? undefined : normalizeMemoryCapture(options.capture);
    if (capture === null || !hasValidCaptureSourceCombination(options.source, capture)) {
      throw new Error("updateMemoryById: invalid memory source");
    }
    if (options.expiresAt !== undefined && !isValidMemoryTimestamp(options.expiresAt)) {
      throw new Error("updateMemoryById: invalid expiresAt timestamp");
    }
    if (options.kind !== undefined && !MEMORY_KINDS.has(options.kind)) throw new Error("updateMemoryById: invalid memory kind");
    const visibleContent = `# ${input.title}\n\n${input.content}\n`;
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let updated: NoteEntry | undefined;
    let previousBody = "";
    let priorContent: string | undefined;
    let fileDigest = "";
    await withAveHomeAuthorityLock(indexPath, async () => {
      const found = this.findManagedMemoryById(safeId);
      const scopeEntry = found
        ? this.entryFromMemoryMetadata(found.filename, found.title, found.content, found.metadata, "")
        : undefined;
      // Scope misses share the not-found result so a caller cannot probe another project's memory.
      if (!found || !scopeEntry || found.metadata.derivation || !this.memoryScopeVisibleForMutation(scopeEntry, options)) {
        throw new Error("updateMemoryById: memory not found");
      }
      if (options.managed) {
        // Checked under the lock, at write time: the decision was made on a snapshot taken before the model call.
        if (!this.memoryScopesEqual(found.metadata.scope, this.consolidationScopeFromOptions(options))) {
          throw new Error("updateMemoryById: memory changed since the decision");
        }
        if (found.metadata.pinned) throw new Error("updateMemoryById: pinned memory");
        if (found.content !== options.managed.expectedContent) throw new Error("updateMemoryById: memory changed since the decision");
      }
      // A note the user wrote stays the user's when the memory manager folds a capture or a tool save into it.
      const keepsUserSource = options.managed !== undefined && found.metadata.source === "user";
      const targetScope: MemoryScope = options.scope === "global" ? { type: "global" } : found.metadata.scope;
      // Same-title copies are never folded. An older copy that keeps its title and scope takes nothing from another file,
      // while the lookup below names only the newest copy, which need not be this one.
      const keepsTitleAndScope = found.title === input.title && this.memoryScopesEqual(found.metadata.scope, targetScope);
      const sameTitle = keepsTitleAndScope ? undefined : this.findExistingManagedMemory(input.title, targetScope);
      if (sameTitle && sameTitle.metadata.id.toLowerCase() !== safeId) {
        throw new Error("updateMemoryById: title-conflict");
      }
      previousBody = this.memoryBodyForPrompt({ filename: found.filename, title: found.title, content: found.content });
      const prior = readUtf8FileSnapshotIfPresent(join(this.memoryDir, found.filename), MAX_MANAGED_MEMORY_FILE_BYTES);
      if (prior && !prior.tooLarge) priorContent = prior.content;
      const { capture: _capture, ...rest } = found.metadata;
      const metadata: MemoryMetadataV1 = {
        ...rest,
        scope: targetScope,
        source: keepsUserSource ? "user" : options.source,
        ...(options.kind ? { kind: options.kind } : {}),
        ...(capture && !keepsUserSource ? { capture: { ...capture } } : {}),
        ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
      };
      const storedContent = [
        MEMORY_MARKER,
        `${MEMORY_METADATA_PREFIX}${encodeMemoryMetadata(metadata)}${MEMORY_METADATA_SUFFIX}`,
        visibleContent,
      ].join("\n");
      this.writeNote(join(this.memoryDir, found.filename), storedContent);
      fileDigest = sha256Text(storedContent);
      if (metadata.scope.type === "global") {
        await this.updateMemoryIndexLocked(indexPath, found.filename, input.title, input.content);
      } else {
        await this.removeMemoryIndexEntryLocked(found.filename, indexPath);
      }
      updated = this.entryFromMemoryMetadata(found.filename, input.title, visibleContent, metadata, new Date().toISOString());
      await this.history.record({
        memoryId: safeId,
        op: "updated",
        actor,
        fields: { title: historyText(input.title), contentDigest: sha256Text(input.content), scope: metadata.scope.type },
        before: historyText(previousBody),
        after: historyText(input.content),
        ...historySession(requestedIn),
      });
    });
    this.memoryIndex = this.readMemoryIndex();
    if (updated) this.memoryNoteChanged(updated.filename);
    if (actor === "user") this.promptMemoryRemovalGeneration += 1;
    return { op: "updated", entry: updated!, fileDigest, ...(priorContent !== undefined ? { priorContent } : {}) };
  }

  /** Delete one managed memory by id within the caller's scope; the same path as deleting its file. */
  async deleteMemoryById(
    id: string,
    options: ProjectScopedMemoryOptions,
    actor: MemoryHistoryActor,
  ): Promise<{ entry: NoteEntry } & MemoryDeleteResult> {
    const safeId = this.validateManagedMemoryId(id, "deleteMemoryById");
    const found = this.findManagedMemoryById(safeId);
    const entry = found
      ? this.entryFromMemoryMetadata(found.filename, found.title, found.content, found.metadata, "")
      : undefined;
    if (!found || !entry || !this.memoryScopeVisibleForMutation(entry, options)) {
      throw new Error("deleteMemoryById: memory not found");
    }
    const { priorContent } = await this.deleteMemory(found.filename, options, actor);
    return { entry, priorContent };
  }

  /**
   * Retire one managed memory: its file moves, byte for byte, to `memories/retired/` beside a provenance record, so it
   * leaves selection, search and the index but its text is never destroyed (owner rule: user data is kept). Pinned and
   * derived memories are refused, as is a memory outside the caller's exact scope. The history keeps its text.
   */
  async retireMemoryById(
    id: string,
    options: ProjectScopedMemoryOptions,
    provenance: MemoryRetirementProvenance,
    actor: MemoryHistoryActor,
    /** Set by the memory manager: retire only while the note still holds the text the model saw. */
    managed?: ManagedMemoryRewrite,
  ): Promise<MemoryRetireResult> {
    const safeId = this.validateManagedMemoryId(id, "retireMemoryById");
    const reason = typeof provenance.reason === "string" ? provenance.reason.trim().slice(0, MAX_RETIREMENT_REASON_CHARS) : "";
    if (!reason || (provenance.decidedBy !== "memory-manager" && provenance.decidedBy !== "expired")) {
      throw new Error("retireMemoryById: invalid provenance");
    }
    const supersededBy = provenance.supersededBy === undefined
      ? undefined : this.validateManagedMemoryId(provenance.supersededBy, "retireMemoryById");
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let result: MemoryRetireResult | undefined;
    await withAveHomeAuthorityLock(indexPath, async () => {
      const found = this.findManagedMemoryById(safeId);
      const entry = found ? this.entryFromMemoryMetadata(found.filename, found.title, found.content, found.metadata, "") : undefined;
      if (!found || !entry || found.metadata.derivation || !this.memoryScopesEqual(found.metadata.scope, this.consolidationScopeFromOptions(options))) {
        throw new Error("retireMemoryById: memory not found");
      }
      if (found.metadata.pinned) throw new Error("retireMemoryById: pinned memory");
      if (managed && found.content !== managed.expectedContent) throw new Error("retireMemoryById: memory changed since the decision");
      const source = join(this.memoryDir, found.filename);
      const snapshot = readUtf8FileSnapshotIfPresent(source, MAX_MANAGED_MEMORY_FILE_BYTES);
      if (!snapshot || snapshot.tooLarge) throw new Error("retireMemoryById: memory not found");
      const retiredDir = join(this.memoryDir, RETIRED_MEMORY_DIR);
      this.files.mkdir(retiredDir, { recursive: true });
      const retiredAt = new Date().toISOString();
      const stem = `${retiredAt.replace(/[^0-9]/g, "").slice(0, 14)}-${safeId.slice(0, 8)}-${found.filename}`;
      // The copy and its record are written before the active file goes, so a crash leaves a duplicate, never a loss. The copy
      // records its digest like any note, so a restore admits only the bytes Ave moved there.
      this.writeNote(join(retiredDir, stem), snapshot.content);
      this.files.write(join(retiredDir, `${stem}.json`), `${JSON.stringify({
        v: 1, id: safeId, filename: found.filename, title: found.title, scope: found.metadata.scope.type,
        retiredAt, reason, decidedBy: provenance.decidedBy, actor, ...(supersededBy ? { supersededBy } : {}),
      }, null, 2)}\n`, "utf-8");
      this.removeNote(source);
      await this.removeMemoryIndexEntryLocked(found.filename, indexPath);
      await this.history.record({
        memoryId: safeId,
        op: "retired",
        actor,
        fields: { title: historyText(found.title), contentDigest: sha256Text(found.content), scope: found.metadata.scope.type },
      });
      result = { entry, retiredFile: stem };
    });
    this.memoryIndex = this.readMemoryIndex();
    this.promptMemoryRemovalGeneration += 1;
    if (!result) throw new Error("retireMemoryById: memory not found");
    this.memoryNoteChanged(result.entry.filename);
    return result;
  }

  /**
   * Mark one memory as time-bound: after `expiresAt` it leaves selection, and the lifecycle pass retires it. `undefined` takes the
   * mark off. With `expected`, the mark changes only while it still reads that.
   */
  async setMemoryExpiresAt(id: string, expiresAt: string | undefined, options: ProjectScopedMemoryOptions, expected?: string): Promise<NoteEntry> {
    const safeId = this.validateManagedMemoryId(id, "setMemoryExpiresAt");
    if (expiresAt !== undefined && !isValidMemoryTimestamp(expiresAt)) throw new Error("setMemoryExpiresAt: invalid expiresAt timestamp");
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let updated: NoteEntry | undefined;
    await withAveHomeAuthorityLock(indexPath, async () => {
      const found = this.findManagedMemoryById(safeId);
      if (!found || found.metadata.derivation || !this.memoryScopesEqual(found.metadata.scope, this.consolidationScopeFromOptions(options))) {
        throw new Error("setMemoryExpiresAt: memory not found");
      }
      if (found.metadata.pinned) throw new Error("setMemoryExpiresAt: pinned memory");
      if (expected !== undefined && found.metadata.expiresAt !== expected) throw new Error("setMemoryExpiresAt: expiry changed");
      const { expiresAt: _previous, ...unbound } = found.metadata;
      const metadata: MemoryMetadataV1 = expiresAt === undefined ? unbound : { ...unbound, expiresAt };
      const visibleContent = found.content;
      this.writeNote(join(this.memoryDir, found.filename), [
        MEMORY_MARKER,
        `${MEMORY_METADATA_PREFIX}${encodeMemoryMetadata(metadata)}${MEMORY_METADATA_SUFFIX}`,
        visibleContent,
      ].join("\n"));
      updated = this.entryFromMemoryMetadata(found.filename, found.title, visibleContent, metadata, new Date().toISOString());
    });
    if (!updated) throw new Error("setMemoryExpiresAt: memory not found");
    this.memoryNoteChanged(updated.filename);
    return updated;
  }

  /** Managed memories whose `expiresAt` has passed, in the given exact scope; selection already ignores them. */
  listExpiredManagedMemories(options: ProjectScopedMemoryOptions): NoteEntry[] {
    const scope = this.consolidationScopeFromOptions(options);
    return this.readMarkdownEntries(this.memoryDir, { includeOtherProjects: true, includeExpired: true })
      .filter((entry) => entry.id !== undefined && !entry.derivation && noteIsExpired(entry)
        && this.entryMatchesConsolidationScope(entry, scope));
  }

  /** Active managed memories in exactly one scope (no globals mixed into a project), for the lifecycle pass. */
  listManagedMemoriesInScope(options: ProjectScopedMemoryOptions): NoteEntry[] {
    const scope = this.consolidationScopeFromOptions(options);
    return this.readMarkdownEntries(this.memoryDir, { includeOtherProjects: true })
      .filter((entry) => entry.id !== undefined && !entry.derivation && this.entryMatchesConsolidationScope(entry, scope));
  }

  /** When the lifecycle pass last ran for this exact scope (global, or one project), in ms since the epoch. */
  readLifecycleLastRun(options: ProjectScopedMemoryOptions): number | undefined {
    const at = this.readLifecycleRuns()[lifecycleScopeKey(options)];
    const ms = at === undefined ? Number.NaN : Date.parse(at);
    return Number.isFinite(ms) ? ms : undefined;
  }

  /** Record a lifecycle pass start, so the six-hour cadence holds across restarts. Throws when the mark cannot be written. */
  async recordLifecycleRun(options: ProjectScopedMemoryOptions, atMs: number): Promise<void> {
    const runs = { ...this.readLifecycleRuns(), [lifecycleScopeKey(options)]: new Date(atMs).toISOString() };
    // Bounded: the oldest projects drop first.
    const kept = Object.entries(runs).sort((left, right) => right[1].localeCompare(left[1])).slice(0, MAX_LIFECYCLE_RUN_SCOPES);
    this.files.mkdir(this.memoryDir, { recursive: true });
    // Through the bound home writer, like every other write under the Ave home.
    await writeAuthorityFileAtomicAtPath(join(this.memoryDir, LIFECYCLE_STATE_FILE), `${JSON.stringify({ v: 1, runs: Object.fromEntries(kept) })}\n`);
  }

  private readLifecycleRuns(): Record<string, string> {
    const snapshot = readUtf8FileSnapshotIfPresent(join(this.memoryDir, LIFECYCLE_STATE_FILE), 64 * 1024);
    if (!snapshot || snapshot.tooLarge) return {};
    let raw: unknown;
    try {
      raw = JSON.parse(snapshot.content);
    } catch {
      // A damaged mark only means the next idle cycle runs a pass; it is rewritten then.
      return {};
    }
    if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.runs)) return {};
    return Object.fromEntries(Object.entries(raw.runs).filter((entry): entry is [string, string] =>
      typeof entry[1] === "string" && isValidMemoryTimestamp(entry[1])));
  }

  /**
   * Retired memories the caller's scope can see (global, and the caller's project), newest first. A copy whose bytes do not match
   * the digest Ave recorded when it retired it is not listed: it cannot be restored.
   */
  listRetiredMemories(options: ProjectScopedMemoryOptions): RetiredMemorySummary[] {
    const retiredDir = join(this.memoryDir, RETIRED_MEMORY_DIR);
    const listed: RetiredMemorySummary[] = [];
    // Names start with the retirement stamp, so newest first is a name sort, and reading stops once the list is full.
    for (const name of readdirIfPresent(retiredDir).sort((left, right) => right.localeCompare(left))) {
      if (listed.length >= MAX_LISTED_RETIRED_MEMORIES) break;
      const copy = this.readRetiredCopy(name);
      if (!copy || !this.memoryScopeVisibleForMutation(copy.entry, options)) continue;
      const record = this.readRetirementRecord(join(retiredDir, `${name}.json`));
      listed.push({
        retiredFile: name,
        id: copy.metadata.id.toLowerCase(),
        title: historyText(copy.title),
        scope: copy.metadata.scope.type,
        ...record,
      });
    }
    return listed;
  }

  /**
   * Put a retired memory back as it was: same id, text and metadata (but for an end date that has passed), under its original file
   * name. A memory the user puts back is not offered to the lifecycle pass again. Refused when the copy is not one
   * Ave retired (its digest does not match), is outside the caller's scope, or its id, file name or title is active again.
   */
  async restoreRetiredMemory(retiredFile: string, options: ProjectScopedMemoryOptions, actor: MemoryHistoryActor): Promise<{ entry: NoteEntry }> {
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let restored: NoteEntry | undefined;
    await withAveHomeAuthorityLock(indexPath, async () => {
      const copy = this.readRetiredCopy(retiredFile);
      if (!copy || !this.memoryScopeVisibleForMutation(copy.entry, options)) throw new Error("restoreRetiredMemory: memory not found");
      const id = copy.metadata.id.toLowerCase();
      if (this.findManagedMemoryById(id, { includeHeldOut: true })) throw new Error("restoreRetiredMemory: memory is active");
      const target = join(this.memoryDir, copy.originalFilename);
      const sameTitle = this.findExistingManagedMemory(copy.title, copy.metadata.scope);
      if (existsSync(target) || sameTitle) throw new RetiredMemoryConflictError();
      // A memory brought back after its end date would be hidden and retired again at once, so the passed date goes.
      const { expiresAt: _passed, ...unbound } = copy.metadata;
      this.writeNote(target, noteIsExpired(copy.entry)
        ? [MEMORY_MARKER, `${MEMORY_METADATA_PREFIX}${encodeMemoryMetadata(unbound)}${MEMORY_METADATA_SUFFIX}`, copy.visible].join("\n")
        : copy.raw);
      this.removeNote(join(this.memoryDir, RETIRED_MEMORY_DIR, retiredFile));
      unlinkIfPresent(join(this.memoryDir, RETIRED_MEMORY_DIR, `${retiredFile}.json`));
      const body = copy.visible.replace(/^#\s+[^\r\n]+(?:\r?\n)*/, "").trim();
      if (copy.metadata.scope.type === "global") await this.updateMemoryIndexLocked(indexPath, copy.originalFilename, copy.title, body);
      restored = { ...copy.entry, filename: copy.originalFilename };
      await this.history.record({
        memoryId: id,
        op: "restored",
        actor,
        fields: { title: historyText(copy.title), contentDigest: sha256Text(body), scope: copy.metadata.scope.type },
      });
    });
    this.memoryIndex = this.readMemoryIndex();
    if (!restored) throw new Error("restoreRetiredMemory: memory not found");
    // Otherwise the next lifecycle pass would undo the person's decision.
    if (actor === "user" && restored.id) await this.idleWork.keep(restored.id);
    this.memoryNoteChanged(restored.filename);
    return { entry: restored };
  }

  private readRetiredCopy(name: string): {
    raw: string; visible: string; title: string; originalFilename: string; metadata: MemoryMetadataV1; entry: NoteEntry;
  } | undefined {
    const match = RETIRED_FILE_PATTERN.exec(name);
    const originalFilename = match?.[1];
    if (!originalFilename || basename(name) !== name || !isMemoryNoteFilename(name) || !isMemoryNoteFilename(originalFilename)) return undefined;
    const path = join(this.memoryDir, RETIRED_MEMORY_DIR, name);
    const snapshot = readUtf8FileSnapshotIfPresent(path, MAX_MANAGED_MEMORY_FILE_BYTES);
    if (!snapshot || snapshot.tooLarge || this.isHeldOutNote(path, snapshot.content)) return undefined;
    const parsed = this.parseMemoryNote(snapshot.content);
    if (!parsed.metadata || parsed.invalidMetadata || parsed.metadata.derivation) return undefined;
    const title = parsed.content.match(/^#\s+([^\r\n]+)/)?.[1]?.trim();
    if (!title) return undefined;
    return {
      raw: snapshot.content,
      visible: parsed.content,
      title,
      originalFilename,
      metadata: parsed.metadata,
      entry: this.entryFromMemoryMetadata(name, title, parsed.content, parsed.metadata, ""),
    };
  }

  /** The record written beside a retired copy: why it left. Display only; a missing or damaged record lists the memory without it. */
  private readRetirementRecord(path: string): Pick<RetiredMemorySummary, "retiredAt" | "reason" | "decidedBy"> {
    const snapshot = readUtf8FileSnapshotIfPresent(path, 16 * 1024);
    if (!snapshot || snapshot.tooLarge) return {};
    let raw: unknown;
    try {
      raw = JSON.parse(snapshot.content);
    } catch {
      return {};
    }
    if (!isRecord(raw)) return {};
    return {
      ...(typeof raw.retiredAt === "string" && isValidMemoryTimestamp(raw.retiredAt) ? { retiredAt: raw.retiredAt } : {}),
      ...(typeof raw.reason === "string" ? { reason: historyText(raw.reason.slice(0, MAX_RETIREMENT_REASON_CHARS)) } : {}),
      ...(raw.decidedBy === "memory-manager" || raw.decidedBy === "expired" ? { decidedBy: raw.decidedBy } : {}),
    };
  }

  /** One memory's change history; the memory must exist in the caller's scope, like any id-based operation. */
  async getMemoryHistory(id: string, options: ProjectScopedMemoryOptions, filename?: string): Promise<MemoryHistoryRead> {
    const safeId = this.validateManagedMemoryId(id, "getMemoryHistory");
    if (filename !== undefined) {
      if (!this.readManagedMemoryAt(filename, safeId, options)) throw new Error("getMemoryHistory: memory not found");
      return this.history.read(safeId);
    }
    const found = this.findManagedMemoryById(safeId);
    const scopeEntry = found
      ? this.entryFromMemoryMetadata(found.filename, found.title, found.content, found.metadata, "")
      : undefined;
    if (!scopeEntry || !this.memoryScopeVisibleForMutation(scopeEntry, options)) {
      throw new Error("getMemoryHistory: memory not found");
    }
    return this.history.read(safeId);
  }

  async updateMemoryIndex(content: string): Promise<void> {
    const targetPath = join(this.memoryDir, "MEMORY.md");
    await withAveHomeAuthorityLock(targetPath, async () => {
      await replaceHomeDoc(targetPath, content);
    });
    this.memoryIndex = this.readMemoryIndex();
  }

  async updateMemoryIndexIfUnchanged(expectedContent: string, nextContent: string): Promise<boolean> {
    const targetPath = join(this.memoryDir, "MEMORY.md");
    let didUpdate = false;
    await withAveHomeAuthorityLock(targetPath, async () => {
      const current = () => (readHomeDocIfPresent(targetPath) ?? "") === expectedContent;
      if (current()) didUpdate = await replaceHomeDoc(targetPath, nextContent, current);
    });
    this.memoryIndex = this.readMemoryIndex();
    return didUpdate;
  }

  async updateMemoryIndexSections(sections: MemoryIndexSectionsPatch): Promise<void> {
    const targetPath = join(this.memoryDir, "MEMORY.md");
    await withAveHomeAuthorityLock(targetPath, async () => {
      const current = readHomeDocIfPresent(targetPath);
      await this.replaceIndexLocked(targetPath, current, this.patchMemoryIndexSections(current ?? getDefaultMemoryIndex(), sections));
    });
    this.memoryIndex = this.readMemoryIndex();
  }

  async deleteMemory(filename: string, options: ProjectScopedMemoryOptions, actor: MemoryHistoryActor): Promise<MemoryDeleteResult> {
    const safeFilename = this.validateDeletableMemoryFilename(filename);
    let deletedId: string | undefined;
    let priorContent: string | null = null;
    let deletedEntry: NoteEntry | undefined;
    const path = join(this.memoryDir, safeFilename);
    const indexPath = join(this.memoryDir, "MEMORY.md");
    await withAveHomeAuthorityLock(indexPath, async () => {
      const snapshot = readUtf8FileSnapshotIfPresent(path, MAX_LEGACY_MEMORY_FILE_BYTES);
      if (snapshot?.tooLarge) {
        throw new Error("deleteMemory: memory file exceeds the supported size");
      }
      if (snapshot) {
        if (this.hasMemoryMarker(snapshot.content) && snapshot.size > MAX_MANAGED_MEMORY_FILE_BYTES) {
          throw new Error("deleteMemory: managed memory file exceeds the supported size");
        }
        const parsed = this.parseMemoryNote(snapshot.content);
        if (parsed.invalidMetadata) throw new Error("deleteMemory: invalid memory metadata");
        const title = parsed.content.match(/^#\s+([^\r\n]+)/)?.[1]?.trim() || safeFilename.replace(/\.md$/i, "");
        const entry = parsed.metadata
          ? this.entryFromMemoryMetadata(safeFilename, title, parsed.content, parsed.metadata, snapshot.mtime.toISOString())
          : {
              filename: safeFilename,
              title,
              content: parsed.content,
              ...(parsed.legacyProject.projectRoot ? { projectRoot: parsed.legacyProject.projectRoot } : {}),
              ...(parsed.legacyProject.projectName ? { projectName: parsed.legacyProject.projectName } : {}),
            };
        if (!this.memoryScopeVisibleForMutation(entry, options)) {
          throw new Error("deleteMemory: memory does not belong to the selected scope");
        }
        deletedId = entry.id;
        // A held-out note's bytes are not handed back for undo: restoring them would record them as written by Ave.
        priorContent = this.isHeldOutNote(path, snapshot.content) ? null : snapshot.content;
        deletedEntry = entry;
      }
      // Deleting removes the text the history kept; if that cannot be done the memory stays and the delete fails.
      if (deletedId) await this.history.scrub(deletedId);
      this.removeNote(path);
      await this.removeMemoryIndexEntryLocked(safeFilename, indexPath);
      // Legacy notes have no id, and the id is a memory's identity, so only managed deletions are recorded.
      if (deletedId) await this.history.record({ memoryId: deletedId, op: "deleted", actor });
    });
    this.memoryIndex = this.readMemoryIndex();
    this.memoryNoteChanged(safeFilename);
    this.promptMemoryRemovalGeneration += 1;
    return { priorContent, ...(deletedEntry ? { entry: deletedEntry } : {}) };
  }

  /**
   * Undo an update: put the file's earlier bytes back only while it still holds exactly the bytes that update wrote, and
   * only while its earlier title is free in its scope. "changed" otherwise; the undo token is the caller's authority.
   */
  async restoreMemoryIfUnchanged(
    filename: string,
    expectedDigest: string,
    priorContent: string,
    actor: MemoryHistoryActor,
  ): Promise<"restored" | "changed"> {
    const safeFilename = this.validateDeletableMemoryFilename(filename);
    const prior = this.parseMemoryNote(priorContent);
    if (!prior.metadata || prior.invalidMetadata) throw new Error("restoreMemoryIfUnchanged: not a managed memory");
    const metadata = prior.metadata;
    const title = prior.content.match(/^#\s+([^\r\n]+)/)?.[1]?.trim();
    if (!title) throw new Error("restoreMemoryIfUnchanged: memory has no title");
    const body = prior.content.replace(/^#\s+[^\r\n]+(?:\r?\n)*/, "").trim();
    const path = join(this.memoryDir, safeFilename);
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let outcome = "changed" as "restored" | "changed";
    await withAveHomeAuthorityLock(indexPath, async () => {
      const current = readUtf8FileSnapshotIfPresent(path, MAX_MANAGED_MEMORY_FILE_BYTES);
      if (!current || current.tooLarge || sha256Text(current.content) !== expectedDigest) return;
      const currentBody = this.parseMemoryNote(current.content).content;
      // An update by id may have renamed it; putting the old title back needs that title free in its scope. A restore that
      // keeps the title changes nothing about which file holds it.
      const currentTitle = currentBody.match(/^#\s+([^\r\n]+)/)?.[1]?.trim();
      if (currentTitle !== title) {
        const holder = this.findExistingManagedMemory(title, metadata.scope);
        if (holder && holder.metadata.id.toLowerCase() !== metadata.id.toLowerCase()) return;
      }
      this.writeNote(path, priorContent);
      if (metadata.scope.type === "global") {
        await this.updateMemoryIndexLocked(indexPath, safeFilename, title, body);
      } else {
        await this.removeMemoryIndexEntryLocked(safeFilename, indexPath);
      }
      await this.history.record({
        memoryId: metadata.id,
        op: "updated",
        actor,
        fields: { title: historyText(title), contentDigest: sha256Text(body), scope: metadata.scope.type },
        before: historyText(this.memoryBodyForPrompt({ filename: safeFilename, title, content: currentBody })),
        after: historyText(body),
      });
      outcome = "restored";
    });
    if (outcome === "restored") {
      this.memoryIndex = this.readMemoryIndex();
      this.memoryNoteChanged(safeFilename);
      this.promptMemoryRemovalGeneration += 1;
    }
    return outcome;
  }

  /**
   * Undo a create: delete the file only while it still holds exactly the bytes that save wrote.
   * "changed" when it was edited or removed since; the undo token is the caller's authority, so no scope check.
   */
  async deleteMemoryIfUnchanged(filename: string, expectedDigest: string, actor: MemoryHistoryActor): Promise<"deleted" | "changed"> {
    const safeFilename = this.validateDeletableMemoryFilename(filename);
    const path = join(this.memoryDir, safeFilename);
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let deletedId: string | undefined;
    let outcome = "changed" as "deleted" | "changed";
    await withAveHomeAuthorityLock(indexPath, async () => {
      const snapshot = readUtf8FileSnapshotIfPresent(path, MAX_MANAGED_MEMORY_FILE_BYTES);
      if (!snapshot || snapshot.tooLarge || sha256Text(snapshot.content) !== expectedDigest) return;
      const parsed = this.parseMemoryNote(snapshot.content);
      if (!parsed.metadata || parsed.invalidMetadata) throw new Error("deleteMemoryIfUnchanged: not a managed memory");
      deletedId = parsed.metadata.id;
      await this.history.scrub(deletedId);
      this.removeNote(path);
      await this.removeMemoryIndexEntryLocked(safeFilename, indexPath);
      await this.history.record({ memoryId: deletedId, op: "deleted", actor });
      outcome = "deleted";
    });
    if (outcome === "deleted") {
      this.memoryIndex = this.readMemoryIndex();
      this.memoryNoteChanged(safeFilename);
      this.promptMemoryRemovalGeneration += 1;
    }
    return outcome;
  }

  /**
   * Undo a delete: write the deleted file's bytes back. "changed" when the file name, the id or the title in its
   * scope has been taken since, so a restore never overwrites or duplicates a newer memory. A failure after the file is
   * written removes it again and throws, so the delete still stands and the same undo can be tried again.
   */
  async restoreDeletedMemory(filename: string, priorContent: string, actor: MemoryHistoryActor): Promise<"restored" | "changed"> {
    const safeFilename = this.validateDeletableMemoryFilename(filename);
    const parsed = this.parseMemoryNote(priorContent);
    if (!parsed.metadata || parsed.invalidMetadata) throw new Error("restoreDeletedMemory: not a managed memory");
    const metadata = parsed.metadata;
    const title = parsed.content.match(/^#\s+([^\r\n]+)/)?.[1]?.trim();
    if (!title) throw new Error("restoreDeletedMemory: memory has no title");
    const body = parsed.content.replace(/^#\s+[^\r\n]+(?:\r?\n)*/, "").trim();
    const path = join(this.memoryDir, safeFilename);
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let outcome = "changed" as "restored" | "changed";
    await withAveHomeAuthorityLock(indexPath, async () => {
      if (existsSync(path)) return;
      // A held-out note still holds its id and title: the restore never duplicates it.
      if (this.findManagedMemoryById(metadata.id.toLowerCase(), { includeHeldOut: true })) return;
      if (this.findExistingManagedMemory(title, metadata.scope, { includeHeldOut: true })) return;
      this.writeNote(path, priorContent);
      let indexed = false;
      try {
        if (metadata.scope.type === "global") {
          await this.updateMemoryIndexLocked(indexPath, safeFilename, title, body);
          indexed = true;
        }
        await this.history.record({
          memoryId: metadata.id,
          op: "created",
          actor,
          fields: { title: historyText(title), contentDigest: sha256Text(body), scope: metadata.scope.type },
        });
      } catch (error) {
        // Put the disk back in its deleted state, so the undo the caller keeps for a retry finds the file name free again.
        if (indexed) {
          try {
            await this.removeMemoryIndexEntryLocked(safeFilename, indexPath);
          } catch (indexError) {
            log.warn("restoreDeletedMemory: index entry could not be rolled back: %s", (indexError as Error).message);
          }
        }
        this.files.remove(path, { force: true });
        forgetAveHomeInputSync(path);
        throw error;
      }
      outcome = "restored";
    });
    if (outcome === "restored") {
      this.memoryIndex = this.readMemoryIndex();
      this.memoryNoteChanged(safeFilename);
    }
    return outcome;
  }

  getAgentsMdEditorDocument(): AgentsMdReadResult {
    try {
      const snapshot = readAgentsMdSnapshot(join(this.aveDir, AGENTS_DOC_NAME));
      if (snapshot !== null) return { ok: true, document: agentsMdEditorDocument(snapshot) };
    } catch (error) {
      if (error instanceof AveHomeInputSizeLimitError) return { ok: false, error: "agents-doc-too-large" };
    }
    return { ok: false, error: "agents-doc-blocked" };
  }

  async updateAgentsMdIfUnchanged(baseline: string, draft: string): Promise<AgentsMdSaveResult> {
    const target = join(this.aveDir, AGENTS_DOC_NAME);
    let snapshot: ReturnType<typeof readAgentsMdSnapshot>;
    try {
      snapshot = readAgentsMdSnapshot(target);
    } catch (error) {
      return { ok: false, error: error instanceof AveHomeInputSizeLimitError ? "agents-doc-too-large" : "agents-doc-blocked" };
    }
    if (snapshot === null || agentsMdEditorDocument(snapshot).baseline !== baseline) return { ok: false, error: "agents-doc-changed" };

    const next = restoreAgentsMdLineEndings(snapshot.text, draft);
    if (next === null || Buffer.from(next, "utf8").toString("utf8") !== next) return { ok: false, error: "agents-doc-blocked" };
    if (inspectAgentsMarkers(next).kind === "invalid") return { ok: false, error: "agents-doc-invalid-markers" };
    if (snapshot.text === next) return { ok: true, document: agentsMdEditorDocument(snapshot) };

    const outcome = await writeAgentsMdSnapshot(target, snapshot, next);
    switch (outcome) {
      case "changed": return { ok: false, error: "agents-doc-changed" };
      case "read-only": return { ok: false, error: "agents-doc-read-only" };
      case "too-large": return { ok: false, error: "agents-doc-too-large" };
      case "blocked": return { ok: false, error: "agents-doc-blocked" };
      default: {
        const read = this.getAgentsMdEditorDocument();
        this.agentsMd = read.ok ? read.document.text : "";
        return {
          ok: true,
          document: read.ok ? read.document : null,
          ...(outcome === "durability-warning" ? { durabilityWarning: true } : {}),
          ...(outcome === "cleanup-warning" ? { cleanupWarning: true } : {}),
        };
      }
    }
  }

  // Missing docs compare as empty; commit under the shared lock only if the reviewed text remains current.
  private async replaceHomeDocIfUnchanged(
    name: string,
    expectedContent: string,
    nextContent: string,
  ): Promise<boolean> {
    const targetPath = join(this.aveDir, name);
    let didWrite = false;
    await withAveHomeAuthorityLock(targetPath, async () => {
      didWrite = await replaceHomeDoc(
        targetPath,
        nextContent,
        () => (readHomeDocIfPresent(targetPath) ?? "") === expectedContent,
      );
    });
    return didWrite;
  }

  async updateUserPreferences(content: string): Promise<void> {
    const targetPath = join(this.aveDir, "user-preferences.md");
    await withAveHomeAuthorityLock(targetPath, async () => {
      await replaceHomeDoc(targetPath, content);
    });
    this.userPreferences = content;
  }

  /** Throws when a write of the profile would be refused, for example while an edit made outside Ave waits for review. */
  assertUserPreferencesWritable(): void {
    assertAveHomeInputWritable(join(this.aveDir, "user-preferences.md"));
  }

  // Background preference refresh must compare-and-swap against concurrent manual edits.
  async updateUserPreferencesIfUnchanged(expectedContent: string, nextContent: string): Promise<boolean> {
    const didWrite = await this.replaceHomeDocIfUnchanged(
      "user-preferences.md",
      expectedContent,
      nextContent,
    );
    this.userPreferences = didWrite ? nextContent : this.readFile("user-preferences.md");
    return didWrite;
  }

  getDir(): string {
    return this.aveDir;
  }

  private ensureStructure(): void {
    // Use exclusive creation to eliminate check-then-write races.
    this.writeDefaultIfAbsent(join(this.aveDir, "user-preferences.md"), t("be_memoryManager.defaultUserPrefs"));
    this.writeDefaultIfAbsent(join(this.memoryDir, "MEMORY.md"), getDefaultMemoryIndex());
  }

  private writeDefaultIfAbsent(path: string, content: string): void {
    // An existing document, trusted or pending review, is never touched.
    if (existsSync(path)) return;
    try {
      writeAveHomeInputFileSync(path, content, { encoding: "utf-8", flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }

  private readFile(name: string): string {
    const path = join(this.aveDir, name);
    const isAgentsDoc = name === AGENTS_DOC_NAME;
    try {
      return readHomeDocIfPresent(path, isAgentsDoc) ?? "";
    } catch (error) {
      if (isAgentsDoc && error instanceof AveHomeInputSizeLimitError) return "";
      throw error;
    }
  }

  private readMemoryIndex(): string {
    const path = join(this.memoryDir, "MEMORY.md");
    const raw = readHomeDocIfPresent(path);
    return raw === null ? "" : this.truncateMemoryIndex(raw);
  }

  private watchDirectoryForPersistentContext(dir: string, filenames: Set<string>): void {
    try {
      const watcher = watch(dir, { persistent: false }, (_eventType, changedName) => {
        const name = typeof changedName === "string" ? basename(changedName) : "";
        if (name !== "" && !filenames.has(name)) return;
        this.schedulePersistentContextReload(name || dir);
      });
      watcher.on("error", (err) => {
        log.warn({ dir, err }, "persistent context watcher failed");
        this.schedulePersistentContextReload(`${dir}:watcher-error`);
      });
      this.persistentContextWatchers.push(watcher);
    } catch (err) {
      log.warn({ dir, err }, "persistent context watcher unavailable");
    }
  }

  private persistentContextFiles(): string[] {
    return [
      join(this.aveDir, AGENTS_DOC_NAME),
      join(this.aveDir, "user-preferences.md"),
      join(this.memoryDir, "MEMORY.md"),
    ];
  }

  private snapshotPersistentContextFiles(): void {
    this.persistentContextFileState.clear();
    for (const path of this.persistentContextFiles()) {
      this.persistentContextFileState.set(path, getFileMtimeMs(path));
    }
  }

  private startPersistentContextPoller(): void {
    if (this.persistentContextPollTimer !== undefined) return;
    const timer = setInterval(() => {
      let changed = false;
      for (const path of this.persistentContextFiles()) {
        const previous = this.persistentContextFileState.get(path);
        const current = getFileMtimeMs(path);
        if (previous !== current) {
          this.persistentContextFileState.set(path, current);
          changed = true;
        }
      }
      if (changed) this.schedulePersistentContextReload("persistent-context-poll");
    }, 500);
    const maybeNodeTimer = timer as ReturnType<typeof setInterval> & { unref?: () => void };
    maybeNodeTimer.unref?.();
    this.persistentContextPollTimer = timer;
  }

  private schedulePersistentContextReload(reason: string): void {
    if (this.persistentContextReloadTimer !== undefined) {
      clearTimeout(this.persistentContextReloadTimer);
    }
    const timer = setTimeout(() => {
      this.persistentContextReloadTimer = undefined;
      try {
        this.load();
        log.info({ reason }, "persistent context reloaded");
      } catch (err) {
        log.warn({ reason, err }, "persistent context reload failed");
      }
    }, 75);
    const maybeNodeTimer = timer as ReturnType<typeof setTimeout> & { unref?: () => void };
    maybeNodeTimer.unref?.();
    this.persistentContextReloadTimer = timer;
  }

  private buildMarkdownContext(entries: NoteEntry[]): string {
    if (entries.length === 0) return "";
    return entries
      .map((entry) => `### ${entry.title}\n${entry.content}`)
      .join("\n\n---\n\n");
  }

  private readMarkdownEntries(
    dir: string,
    options: MemoryReadOptions & { excludeMarkedMemory?: boolean; includeOtherProjects?: true; includeExpired?: true } = {},
  ): NoteEntry[] {
    return readdirIfPresent(dir)
      .filter((filename) => isMemoryNoteFilename(filename))
      .flatMap((filename) => {
        const entry = this.readMarkdownEntry(dir, filename, options);
        if (!entry) return [];
        if (options.includeOtherProjects) return options.includeExpired || !noteIsExpired(entry) ? [entry] : [];
        return this.matchesMemoryRead(entry, options) ? [entry] : [];
      })
      .sort((left, right) =>
        new Date(right.updatedAt ?? 0).getTime() - new Date(left.updatedAt ?? 0).getTime()
        || left.filename.localeCompare(right.filename),
      );
  }

  /**
   * One note file parsed into an entry, with no scope filter; `null` when missing, too large, invalid or held out. The one read
   * point for listings, the retrieval index and the re-check of every selected note, so a held-out note is never indexed or injected.
   */
  private readMarkdownEntry(dir: string, filename: string, options: { excludeMarkedMemory?: boolean } = {}): NoteEntry | null {
    const path = join(dir, filename);
    const snapshot = readUtf8FileSnapshotIfPresent(path, MAX_LEGACY_MEMORY_FILE_BYTES);
    if (!snapshot || snapshot.tooLarge) return null;
    // Only a note Ave wrote reaches prompts, recall, consolidation or the memory map (owner decision 2026-12-21).
    if (this.isHeldOutNote(path, snapshot.content)) return null;
    if (this.hasMemoryMarker(snapshot.content) && snapshot.size > MAX_MANAGED_MEMORY_FILE_BYTES) return null;
    const parsed = this.parseMemoryNote(snapshot.content);
    if (parsed.invalidMetadata || (options.excludeMarkedMemory && this.hasMemoryMarker(snapshot.content))) return null;
    const titleMatch = parsed.content.match(/^#\s+([^\r\n]+)/);
    return parsed.metadata
      ? this.entryFromMemoryMetadata(
          filename,
          titleMatch?.[1]?.trim() || filename.replace(/\.md$/i, ""),
          parsed.content,
          parsed.metadata,
          snapshot.mtime.toISOString(),
        )
      : {
          filename,
          title: titleMatch?.[1]?.trim() || filename.replace(/\.md$/i, ""),
          content: parsed.content,
          updatedAt: snapshot.mtime.toISOString(),
          ...(parsed.legacyProject.projectRoot ? { projectRoot: parsed.legacyProject.projectRoot } : {}),
          ...(parsed.legacyProject.projectName ? { projectName: parsed.legacyProject.projectName } : {}),
        };
  }

  /** What the retrieval index stores for one note file: the visibility inputs and the text to search. */
  private readIndexedNote(filename: string): IndexedNote | null {
    const entry = this.readMarkdownEntry(this.memoryDir, filename);
    if (!entry) return null;
    return {
      filename,
      ...(entry.id !== undefined ? { id: entry.id } : {}),
      ...(entry.projectRoot !== undefined ? { projectRoot: entry.projectRoot } : {}),
      ...(entry.projectName !== undefined ? { projectName: entry.projectName } : {}),
      derived: this.isDerivedMemory(entry),
      pinned: entry.pinned === true,
      ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
      updatedAt: entry.updatedAt ?? "",
      title: entry.title,
      body: this.memoryBodyForPrompt(entry),
    };
  }

  private searchEntries(entries: NoteEntry[], query: string): NoteEntry[] {
    const lower = query.toLocaleLowerCase();
    return entries.filter(
      (note) => note.title.toLocaleLowerCase().includes(lower) || note.content.toLocaleLowerCase().includes(lower),
    ).slice(0, 50);
  }

  private hasMemoryMarker(content: string): boolean {
    const firstLine = content.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
    return /^<!--\s*ave:kind=memory\s*-->$/i.test(firstLine);
  }

  private parseMemoryNote(rawContent: string): ParsedMemoryNote {
    const lines = rawContent.replace(/^\uFEFF/, "").split(/\r?\n/);
    let cursor = 0;
    let encodedMetadata: string | undefined;
    let projectRoot: string | undefined;
    let projectName: string | undefined;
    let invalidMetadata = false;

    while (cursor < lines.length) {
      const line = lines[cursor] ?? "";
      if (/^<!--\s*ave:kind=memory\s*-->$/i.test(line)) {
        cursor += 1;
        continue;
      }
      if (/^<!--\s*ave:memory-meta:/i.test(line)) {
        const match = /^<!--\s*ave:memory-meta:([A-Za-z0-9_-]+)\s*-->$/i.exec(line);
        if (!match || encodedMetadata !== undefined) invalidMetadata = true;
        else encodedMetadata = match[1];
        cursor += 1;
        continue;
      }
      const rootMatch = new RegExp(`^${escapeRegExp(MEMORY_PROJECT_ROOT_PREFIX)}\\s*(.*?)\\s*-->$`, "i").exec(line);
      if (rootMatch) {
        if (projectRoot !== undefined) invalidMetadata = true;
        else {
          const normalizedRoot = normalizeMetadataString(rootMatch[1], MAX_PROJECT_ROOT_CHARS);
          if (!normalizedRoot) invalidMetadata = true;
          else projectRoot = normalizedRoot;
        }
        cursor += 1;
        continue;
      }
      const nameMatch = new RegExp(`^${escapeRegExp(MEMORY_PROJECT_NAME_PREFIX)}\\s*(.*?)\\s*-->$`, "i").exec(line);
      if (nameMatch) {
        if (projectName !== undefined) invalidMetadata = true;
        else {
          const normalizedName = normalizeMetadataString(nameMatch[1], MAX_PROJECT_NAME_CHARS);
          if (!normalizedName) invalidMetadata = true;
          else projectName = normalizedName;
        }
        cursor += 1;
        continue;
      }
      if (/^<!--\s*ave:/i.test(line)) invalidMetadata = true;
      break;
    }

    const content = lines.slice(cursor).join("\n");
    if (encodedMetadata !== undefined) {
      const metadata = !invalidMetadata ? decodeMemoryMetadata(encodedMetadata) : null;
      return { content, metadata: metadata ?? undefined, legacyProject: {}, invalidMetadata: metadata === null || invalidMetadata };
    }
    return {
      content,
      legacyProject: {
        ...(projectRoot ? { projectRoot } : {}),
        ...(projectName ? { projectName } : {}),
      },
      invalidMetadata,
    };
  }

  private matchesMemoryRead(entry: NoteEntry, options: MemoryReadOptions): boolean {
    if (noteIsExpired(entry)) return false;
    const isManagedGlobal = entry.id !== undefined && !entry.projectRoot;
    if (options.scope === "global") return isManagedGlobal;
    // Detached callers cannot enumerate project-managed memory; retain visibility of unscoped legacy notes.
    if (!options.projectRoot) return !entry.projectRoot;
    if (isManagedGlobal) return true;
    return projectRootEquals(entry.projectRoot, options.projectRoot)
      || (options.includeUnscoped === true && !entry.projectRoot);
  }

  private memoryScopeVisibleForMutation(entry: NoteEntry, options: ProjectScopedMemoryOptions): boolean {
    if (!options.projectRoot) return !entry.projectRoot;
    return !entry.projectRoot || projectRootEquals(entry.projectRoot, options.projectRoot);
  }

  private isPromptVisibleMemory(entry: NoteEntry, options: MemorySelectionOptions): boolean {
    return this.promptVisibility({ ...entry, derived: this.isDerivedMemory(entry) }, options);
  }

  // The one prompt-visibility rule, for notes read from disk and for the retrieval index's stored metadata alike.
  private promptVisibility(note: Pick<IndexedNoteMeta, "id" | "projectRoot" | "expiresAt" | "derived">, options: ProjectScopedMemoryOptions): boolean {
    if (note.derived || noteIsExpired(note)) return false;
    if (!options.projectRoot) return !note.projectRoot;
    if (note.id !== undefined && !note.projectRoot) return true;
    return projectRootEquals(note.projectRoot, options.projectRoot)
      || (options.includeUnscoped === true && !note.projectRoot);
  }

  private memoryBodyForPrompt(entry: NoteEntry): string {
    return entry.content.replace(/^#\s+[^\r\n]+\r?\n?/, "").trim();
  }

  private withoutSavedMemoryIndexEntries(markdown: string): string {
    const lines = markdown.replace(/\r\n/g, "\n").split("\n");
    const kept: string[] = [];
    let skippingSavedMemories = false;
    for (const line of lines) {
      if (/^##\s+Saved Memories\s*$/i.test(line)) {
        skippingSavedMemories = true;
        continue;
      }
      if (skippingSavedMemories && /^##\s+/.test(line)) skippingSavedMemories = false;
      if (!skippingSavedMemories) kept.push(line);
    }
    return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  private assertManagedMemoryInput(title: string, content: string): { title: string; content: string } {
    const safeTitle = typeof title === "string" ? title.trim() : "";
    const safeContent = typeof content === "string" ? content.trim() : "";
    if (!safeTitle || !safeContent) throw new Error("saveMemory: title and content are required");
    if (safeTitle.length > MAX_MANAGED_MEMORY_TITLE_CHARS) {
      throw new Error(`saveMemory: title exceeds ${MAX_MANAGED_MEMORY_TITLE_CHARS} characters`);
    }
    if (safeContent.length > MAX_MANAGED_MEMORY_CONTENT_CHARS) {
      throw new Error(`saveMemory: content exceeds ${MAX_MANAGED_MEMORY_CONTENT_CHARS} characters`);
    }
    // Every refusal of the text itself carries the stable reason `unsafe-text`.
    if (/[\u0000-\u001F\u007F\u2028\u2029]/.test(safeTitle)) {
      throw new Error("saveMemory: unsafe-text: title must be a single-line label without control characters");
    }
    if (MEMORY_INVISIBLE_CHARS.test(`${safeTitle}\n${safeContent}`)) {
      throw new Error("saveMemory: unsafe-text: zero-width and bidi control characters are not allowed");
    }
    if (/<!--\s*ave:/i.test(`${safeTitle}\n\n${safeContent}`)) {
      throw new Error("saveMemory: unsafe-text: the ave marker namespace is reserved");
    }
    return { title: safeTitle, content: safeContent };
  }

  private createMemoryMetadata(options: MemorySaveOptions): MemoryMetadataV1 {
    const kind = options.kind ?? "note";
    const state: MemoryState = "active";
    const source = options.source ?? "user";
    if (!MEMORY_KINDS.has(kind)) throw new Error("saveMemory: invalid memory kind");
    if (!MEMORY_SOURCES.has(source)) throw new Error("saveMemory: invalid memory source");
    if (options.confirmedAt !== undefined && !isValidMemoryTimestamp(options.confirmedAt)) {
      throw new Error("saveMemory: invalid confirmedAt timestamp");
    }
    if (options.expiresAt !== undefined && !isValidMemoryTimestamp(options.expiresAt)) {
      throw new Error("saveMemory: invalid expiresAt timestamp");
    }
    const normalizedCapture = options.capture === undefined ? undefined : normalizeMemoryCapture(options.capture);
    if (options.capture !== undefined && !normalizedCapture) throw new Error("saveMemory: invalid capture provenance");
    const capture = normalizedCapture ?? undefined;
    if (!hasValidCaptureSourceCombination(source, capture)) {
      throw new Error("saveMemory: capture provenance does not match the memory source");
    }
    const origin = options.origin === undefined ? undefined : normalizeMemoryOrigin(options.origin);
    if (origin === null) throw new Error("saveMemory: invalid origin");

    const projectRoot = normalizeMetadataString(options.projectRoot, MAX_PROJECT_ROOT_CHARS);
    const projectName = normalizeMetadataString(options.projectName, MAX_PROJECT_NAME_CHARS);
    if (typeof options.projectRoot === "string" && options.projectRoot.trim().length > MAX_PROJECT_ROOT_CHARS) {
      throw new Error("saveMemory: projectRoot exceeds the maximum length");
    }
    if (typeof options.projectName === "string" && options.projectName.trim().length > MAX_PROJECT_NAME_CHARS) {
      throw new Error("saveMemory: projectName exceeds the maximum length");
    }
    const now = new Date().toISOString();
    const scope: MemoryScope = projectRoot
      ? { type: "project", projectRoot, ...(projectName ? { projectName } : {}) }
      : { type: "global" };
    return {
      v: 1,
      id: randomUUID(),
      scope,
      kind,
      state,
      source,
      createdAt: now,
      confirmedAt: options.confirmedAt ?? now,
      ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
      ...(options.pinned === true ? { pinned: true } : {}),
      ...(capture ? { capture: { ...capture } } : {}),
      ...(origin ? { origin } : {}),
    };
  }

  private mergeExistingMemoryMetadata(
    existing: MemoryMetadataV1,
    requested: MemoryMetadataV1,
    options: MemorySaveOptions,
  ): MemoryMetadataV1 {
    const pinned = options.pinned === undefined ? existing.pinned : options.pinned === true;
    const expiresAt = options.expiresAt ?? existing.expiresAt;
    return {
      v: 1,
      id: existing.id,
      scope: existing.scope,
      kind: options.kind ?? existing.kind,
      state: "active",
      // Provenance describes the latest content, so it follows the save that wrote it.
      source: requested.source,
      createdAt: existing.createdAt,
      confirmedAt: existing.confirmedAt ?? requested.confirmedAt ?? new Date().toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
      ...(pinned ? { pinned: true } : {}),
      ...(requested.capture ? { capture: { ...requested.capture } } : {}),
      // Origin is set only when a memory is created; a memory first saved without one (a direct UI save) never gains one.
      ...(existing.origin ? { origin: { ...existing.origin } } : {}),
    };
  }

  private entryFromMemoryMetadata(
    filename: string,
    title: string,
    content: string,
    metadata: MemoryMetadataV1,
    updatedAt: string,
  ): NoteEntry {
    const project = metadata.scope.type === "project" ? metadata.scope : undefined;
    return {
      filename,
      title,
      content,
      updatedAt,
      id: metadata.id,
      kind: metadata.kind,
      state: metadata.state,
      source: metadata.source,
      createdAt: metadata.createdAt,
      ...(metadata.confirmedAt ? { confirmedAt: metadata.confirmedAt } : {}),
      ...(metadata.expiresAt ? { expiresAt: metadata.expiresAt } : {}),
      ...(metadata.pinned ? { pinned: true } : {}),
      ...(metadata.derivation ? { derivation: { ...metadata.derivation } } : {}),
      ...(metadata.capture ? { capture: { ...metadata.capture } } : {}),
      ...(metadata.origin ? { origin: { ...metadata.origin } } : {}),
      ...(project?.projectRoot ? { projectRoot: project.projectRoot } : {}),
      ...(project?.projectName ? { projectName: project.projectName } : {}),
    };
  }

  private memoryScopesEqual(left: MemoryScope, right: MemoryScope): boolean {
    if (left.type === "global") return right.type === "global";
    if (right.type !== "project") return false;
    return projectRootEquals(left.projectRoot, right.projectRoot);
  }

  private consolidationScopeFromOptions(options: ProjectScopedMemoryOptions): MemoryScope {
    const projectRoot = normalizeMetadataString(options.projectRoot, MAX_PROJECT_ROOT_CHARS);
    if (!projectRoot) return { type: "global" };
    const projectName = normalizeMetadataString(options.projectName, MAX_PROJECT_NAME_CHARS);
    return {
      type: "project",
      projectRoot,
      ...(projectName ? { projectName } : {}),
    };
  }

  private cloneMemoryScope(scope: MemoryScope): MemoryScope {
    return scope.type === "global"
      ? { type: "global" }
      : {
          type: "project",
          projectRoot: scope.projectRoot,
          ...(scope.projectName ? { projectName: scope.projectName } : {}),
        };
  }

  private isValidConsolidationScope(scope: unknown): scope is MemoryScope {
    if (!isRecord(scope)) return false;
    if (scope.type === "global") return true;
    return scope.type === "project"
      && typeof scope.projectRoot === "string"
      && scope.projectRoot.length <= MAX_PROJECT_ROOT_CHARS
      && projectRootKey(scope.projectRoot) !== undefined
      && (scope.projectName === undefined
        || (typeof scope.projectName === "string" && scope.projectName.length <= MAX_PROJECT_NAME_CHARS));
  }

  private isValidConsolidationSnapshot(snapshot: unknown): snapshot is MemoryConsolidationSnapshot {
    return isRecord(snapshot)
      && this.isValidConsolidationScope(snapshot.scope)
      && Array.isArray(snapshot.sources)
      && typeof snapshot.sourceFingerprint === "string"
      && SHA256_HEX.test(snapshot.sourceFingerprint);
  }

  // Default-project memory is ordinary project memory here; global sources are global records only.
  // Unscoped legacy notes (no id, no project marker) remain global sources, unchanged by the split.
  private getConsolidationSnapshotForScope(scope: MemoryScope): MemoryConsolidationSnapshot {
    const sourceOptions: MemoryReadOptions = scope.type === "project"
      ? { projectRoot: scope.projectRoot }
      : {};
    const sources = this.readMarkdownEntries(this.memoryDir, sourceOptions)
      .filter((entry) => this.entryMatchesConsolidationScope(entry, scope) && this.isConsolidationSource(entry))
      .slice(0, MAX_CONSOLIDATION_SOURCE_NOTES)
      .map((entry) => this.cloneMemoryEntry(entry));
    const sourceFingerprint = sha256Text(JSON.stringify({
      v: 1,
      scope: this.consolidationScopeFingerprintValue(scope),
      sources: sources.map((entry) => ({
        filename: entry.filename,
        title: entry.title,
        content: entry.content,
        updatedAt: entry.updatedAt,
        id: entry.id,
        kind: entry.kind,
        state: entry.state,
        source: entry.source,
        createdAt: entry.createdAt,
        confirmedAt: entry.confirmedAt,
        expiresAt: entry.expiresAt,
        pinned: entry.pinned,
        projectRoot: entry.projectRoot ? projectRootKey(entry.projectRoot) ?? entry.projectRoot : undefined,
        projectName: entry.projectName,
      })),
    }));
    return {
      scope: this.cloneMemoryScope(scope),
      sources,
      sourceFingerprint,
    };
  }

  private consolidationScopeFingerprintValue(scope: MemoryScope): Record<string, string | number> {
    if (scope.type === "global") return { type: "global", v: 1 };
    return {
      type: "project",
      v: 1,
      projectRoot: projectRootKey(scope.projectRoot) ?? scope.projectRoot,
    };
  }

  private cloneMemoryEntry(entry: NoteEntry): NoteEntry {
    return {
      ...entry,
      ...(entry.derivation ? { derivation: { ...entry.derivation } } : {}),
      ...(entry.capture ? { capture: { ...entry.capture } } : {}),
      ...(entry.origin ? { origin: { ...entry.origin } } : {}),
    };
  }

  private entryMatchesConsolidationScope(entry: NoteEntry, scope: MemoryScope): boolean {
    return scope.type === "global"
      ? !entry.projectRoot
      : entry.projectRoot !== undefined && projectRootEquals(entry.projectRoot, scope.projectRoot);
  }

  private isDerivedMemory(entry: NoteEntry): boolean {
    return entry.derivation?.type === "consolidated-overview";
  }

  private isConsolidationSource(entry: NoteEntry): boolean {
    return !this.isDerivedMemory(entry)
      && !noteIsExpired(entry)
      && (entry.state === undefined || entry.state === "active");
  }

  private findConsolidatedMemoryOverview(scope: MemoryScope): NoteEntry | undefined {
    const options: MemoryReadOptions = scope.type === "project"
      ? { projectRoot: scope.projectRoot }
      : {};
    return this.readMarkdownEntries(this.memoryDir, options).find((entry) =>
      this.entryMatchesConsolidationScope(entry, scope)
      && this.isDerivedMemory(entry)
      && entry.kind === "reference"
      && entry.state === "active"
      && entry.source === "assistant",
    );
  }

  private consolidatedOverviewTitle(scope: MemoryScope): string {
    return scope.type === "global"
      ? "Long-term Memory Overview"
      : "Project Long-term Memory Overview";
  }

  /**
   * The memory a same-title save in `scope` updates: the newest such file (by modification time, then name, so the choice
   * never depends on directory order). Other files with that title and scope are left alone.
   */
  private findExistingManagedMemory(
    title: string,
    scope: MemoryScope,
    lookup: { includeHeldOut?: true } = {},
  ): { filename: string; metadata: MemoryMetadataV1 } | undefined {
    const matches: Array<{ filename: string; metadata: MemoryMetadataV1; mtimeMs: number }> = [];
    for (const filename of readdirIfPresent(this.memoryDir)) {
      if (!isMemoryNoteFilename(filename)) continue;
      const path = join(this.memoryDir, filename);
      const snapshot = readUtf8FileSnapshotIfPresent(path, MAX_MANAGED_MEMORY_FILE_BYTES);
      if (!snapshot || snapshot.tooLarge) continue;
      // A same-title save never takes metadata from a held-out note; it gets a file of its own.
      if (!lookup.includeHeldOut && this.isHeldOutNote(path, snapshot.content)) continue;
      const parsed = this.parseMemoryNote(snapshot.content);
      if (!parsed.metadata || parsed.invalidMetadata) continue;
      if (parsed.metadata.derivation) continue;
      const existingTitle = parsed.content.match(/^#\s+([^\r\n]+)/)?.[1]?.trim();
      if (existingTitle === title && this.memoryScopesEqual(parsed.metadata.scope, scope)) {
        matches.push({ filename, metadata: parsed.metadata, mtimeMs: snapshot.mtime.getTime() });
      }
    }
    if (matches.length === 0) return undefined;
    matches.sort((x, y) => y.mtimeMs - x.mtimeMs || (x.filename < y.filename ? -1 : x.filename > y.filename ? 1 : 0));
    const newest = matches[0]!;
    return { filename: newest.filename, metadata: newest.metadata };
  }

  private validateManagedMemoryId(id: string, operation: string): string {
    if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
      throw new Error(`${operation}: invalid memory id`);
    }
    return id.toLowerCase();
  }

  private findManagedMemoryById(
    id: string,
    lookup: { includeHeldOut?: true } = {},
  ): { filename: string; title: string; content: string; metadata: MemoryMetadataV1 } | undefined {
    for (const filename of readdirIfPresent(this.memoryDir)) {
      if (!isMemoryNoteFilename(filename)) continue;
      const path = join(this.memoryDir, filename);
      const snapshot = readUtf8FileSnapshotIfPresent(path, MAX_MANAGED_MEMORY_FILE_BYTES);
      if (!snapshot || snapshot.tooLarge) continue;
      if (!lookup.includeHeldOut && this.isHeldOutNote(path, snapshot.content)) continue;
      const parsed = this.parseMemoryNote(snapshot.content);
      if (!parsed.metadata || parsed.invalidMetadata || parsed.metadata.id.toLowerCase() !== id) continue;
      const title = parsed.content.match(/^#\s+([^\r\n]+)/)?.[1]?.trim();
      if (!title) continue;
      return {
        filename,
        title,
        content: parsed.content,
        metadata: parsed.metadata,
      };
    }
    return undefined;
  }

  private allocateMemoryFilename(title: string, id: string): string {
    const base = this.memoryFilenameForTitle(title);
    if (!existsSync(join(this.memoryDir, base))) return base;
    const stem = base.replace(/\.md$/i, "");
    const suffix = id.slice(0, 8);
    let candidate = `${stem}--${suffix}.md`;
    let collision = 2;
    while (existsSync(join(this.memoryDir, candidate))) {
      candidate = `${stem}--${suffix}-${collision}.md`;
      collision += 1;
    }
    return candidate;
  }

  private migrateLegacyDirectory(legacyName: string, currentName: string): void {
    const legacyPath = join(this.aveDir, legacyName);
    const currentPath = join(this.aveDir, currentName);
    if (!existsSync(legacyPath)) return;
    if (!existsSync(currentPath)) {
      this.files.rename(legacyPath, currentPath);
      return;
    }
    for (const entry of readdirSync(legacyPath)) {
      const source = join(legacyPath, entry);
      const target = join(currentPath, entry);
      if (existsSync(target)) continue;
      this.files.rename(source, target);
    }
    log.warn(`${legacyName}/ exists alongside ${currentName}/; moved non-conflicting entries into ${currentName}/`);
  }

  private async replaceIndexLocked(path: string, previous: string | null, next: string): Promise<void> {
    if (!await replaceHomeDoc(path, next, () => readHomeDocIfPresent(path) === previous)) {
      throw new Error("Memory index changed during update");
    }
  }

  private async updateMemoryIndexLocked(targetPath: string, filename: string, title: string, content: string): Promise<void> {
    const safeTitle = title.replace(/[\r\n\[\]]/g, " ").trim() || filename.replace(".md", "");
    const excerpt = content.replace(/\s+/g, " ").trim().slice(0, 140);
    const line = `- [${safeTitle}](./${filename}) — ${excerpt}`;
    const previous = readHomeDocIfPresent(targetPath);
    const existing = previous ?? getDefaultMemoryIndex();
    const lines = existing.split(/\r?\n/);
    const linkNeedle = `](./${filename})`;
    const idx = lines.findIndex((l) => l.includes(linkNeedle));
    if (idx >= 0) {
      lines[idx] = line;
    } else {
      if (!existing.includes("## Saved Memories")) {
        lines.push("", "## Saved Memories", "");
      }
      lines.push(line);
    }
    await this.replaceIndexLocked(targetPath, previous, lines.join("\n").replace(/\n{4,}/g, "\n\n\n"));
  }

  private patchMemoryIndexSections(markdown: string, sections: MemoryIndexSectionsPatch): string {
    let next = this.ensureMemoryIndexSections(markdown);
    if (sections.urgentMemory !== undefined) {
      next = this.replaceMemoryIndexSection(next, "Urgent Memory", sections.urgentMemory);
    }
    if (sections.references !== undefined) {
      next = this.replaceMemoryIndexSection(next, "References", sections.references);
    }
    return `${next.trim()}\n`;
  }

  private ensureMemoryIndexSections(markdown: string): string {
    const base = markdown.trim() ? markdown.trim() : "# Ave Memory Index";
    let next = base.startsWith("# ") ? base : `# Ave Memory Index\n\n${base}`;
    next = this.ensureMemoryIndexSection(next, "Urgent Memory", t("be_memoryManager.urgentMemoryPlaceholder"));
    next = this.ensureMemoryIndexSection(next, "References", t("be_memoryManager.referencesPlaceholder"));
    next = this.ensureMemoryIndexSection(next, "Saved Memories", "");
    return next;
  }

  private ensureMemoryIndexSection(markdown: string, heading: string, placeholder: string): string {
    if (this.hasMemoryIndexSection(markdown, heading)) return markdown;
    const block = `## ${heading}\n\n${placeholder}`.trimEnd();
    if (heading !== "Saved Memories") {
      const savedIndex = markdown.search(/^##\s+Saved Memories\s*$/im);
      if (savedIndex >= 0) {
        return `${markdown.slice(0, savedIndex).trimEnd()}\n\n${block}\n\n${markdown.slice(savedIndex).trimStart()}`;
      }
    }
    return `${markdown.trimEnd()}\n\n${block}`;
  }

  private replaceMemoryIndexSection(markdown: string, heading: string, body: string): string {
    const lines = markdown.replace(/\r\n/g, "\n").split("\n");
    const headingRegex = new RegExp(`^##\\s+${escapeRegExp(heading)}\\s*$`, "i");
    const nextHeadingRegex = /^##\s+/;
    const start = lines.findIndex((line) => headingRegex.test(line));
    const sectionLines = [`## ${heading}`, "", ...body.trim().split(/\r?\n/).filter((line) => line.length > 0)];
    if (start < 0) {
      return `${markdown.trimEnd()}\n\n${sectionLines.join("\n")}`;
    }

    let end = start + 1;
    while (end < lines.length && !nextHeadingRegex.test(lines[end])) {
      end += 1;
    }
    return [...lines.slice(0, start), ...sectionLines, "", ...lines.slice(end)].join("\n").replace(/\n{4,}/g, "\n\n\n");
  }

  private hasMemoryIndexSection(markdown: string, heading: string): boolean {
    return new RegExp(`^##\\s+${escapeRegExp(heading)}\\s*$`, "im").test(markdown);
  }

  private memoryFilenameForTitle(title: string): string {
    const filename = `${this.slugify(title)}.md`;
    return this.isMemoryIndexFilename(filename) ? "memory-entry.md" : filename;
  }

  private async removeMemoryIndexEntryLocked(filename: string, targetPath: string): Promise<void> {
    const existing = readHomeDocIfPresent(targetPath);
    if (existing === null) {
      this.memoryIndex = "";
      return;
    }
    const linkNeedle = `](./${filename})`;
    const lines = existing.split(/\r?\n/).filter((line) => !line.includes(linkNeedle));
    await this.replaceIndexLocked(targetPath, existing, lines.join("\n"));
  }

  private validateDeletableMemoryFilename(filename: string): string {
    if (
      typeof filename !== "string" ||
      filename.trim() === "" ||
      filename.includes("\0") ||
      basename(filename) !== filename ||
      !filename.toLowerCase().endsWith(".md")
    ) {
      throw new Error("deleteMemory: invalid memory filename");
    }
    if (this.isMemoryIndexFilename(filename)) {
      throw new Error("deleteMemory: MEMORY.md is an index file and cannot be deleted as a memory entry");
    }
    return filename;
  }

  /** Whether these exact bytes of a user-store note lack Ave's provenance entry (owner decision 2026-12-21). Other stores read as before. */
  private isHeldOutNote(path: string, content: string): boolean {
    return aveHomeMemoryNoteProvenance(path, content) === "held-out";
  }

  /** Every note write records the digest of its bytes, so the note is admitted as one Ave wrote. */
  private writeNote(path: string, content: string): void {
    writeHomeDocSync(path, content);
  }

  /** A deleted note drops its entry, so its old bytes restored from elsewhere are not admitted. */
  private removeNote(path: string): void {
    // Entry first: if the manifest cannot be written the delete fails with the file still there, never a stale entry for bytes
    // that could be put back later.
    forgetAveHomeInputSync(path);
    unlinkIfPresent(path);
  }

  /** Notes held out of prompts and recall because Ave cannot confirm it wrote them; titles only, for the memory panel and the report. */
  listHeldOutMemoryNotes(): HeldOutMemoryNote[] {
    const heldOut: HeldOutMemoryNote[] = [];
    for (const filename of readdirIfPresent(this.memoryDir)) {
      if (!isMemoryNoteFilename(filename)) continue;
      const path = join(this.memoryDir, filename);
      const snapshot = readUtf8FileSnapshotIfPresent(path, MAX_LEGACY_MEMORY_FILE_BYTES);
      if (!snapshot || snapshot.tooLarge || !this.isHeldOutNote(path, snapshot.content)) continue;
      const parsed = this.parseMemoryNote(snapshot.content);
      const title = parsed.content.match(/^#\s+([^\r\n]+)/)?.[1]?.trim();
      heldOut.push({ filename, title: historyText(title || filename.replace(/\.md$/i, "")) });
    }
    return heldOut.sort((left, right) => left.filename.localeCompare(right.filename));
  }

  /**
   * The one-shot re-admission at the first attended session (owner decision 2026-12-21): a held-out managed note written before note
   * provenance existed is admitted only when the newest row of Ave's own change history for its id is not a deletion, is not unsure, and
   * names this exact body digest, masked title and scope. Id-less legacy notes and generated overviews have no such row and stay held
   * out. The window closes afterwards, so the history, which is not itself a trust input, is never an admission source again.
   * Returns undefined when the re-admission already ran or this store is not under the home manifest.
   */
  async readmitLegacyMemoryNotesOnce(): Promise<MemoryNoteReadmission | undefined> {
    if (!isAveHomeMemoryNoteReadmissionDue()) return undefined;
    const indexPath = join(this.memoryDir, "MEMORY.md");
    let result: MemoryNoteReadmission | undefined;
    await withAveHomeAuthorityLock(indexPath, async () => {
      if (!isAveHomeMemoryNoteReadmissionDue()) return;
      // Only the user's store is under the home manifest; another store (side chat, sub-agents) must never close the window.
      if (aveHomeMemoryNoteProvenance(join(this.memoryDir, "provenance-probe.md"), "") === "ungated") return;
      const { newest, unsure } = await this.history.readNewestRows();
      const vouched: Array<{ path: string; content: string }> = [];
      for (const filename of readdirIfPresent(this.memoryDir)) {
        if (!isMemoryNoteFilename(filename)) continue;
        const path = join(this.memoryDir, filename);
        const snapshot = readUtf8FileSnapshotIfPresent(path, MAX_MANAGED_MEMORY_FILE_BYTES);
        if (!snapshot || snapshot.tooLarge || !this.isHeldOutNote(path, snapshot.content)) continue;
        if (this.historyVouchesFor(snapshot.content, newest, unsure)) vouched.push({ path, content: snapshot.content });
      }
      const readmitted = await completeAveHomeMemoryNoteReadmission(vouched);
      result = { readmitted, heldOut: this.listHeldOutMemoryNotes() };
    });
    // Re-admitted notes keep their bytes, so the retrieval index re-reads every note to pick them up.
    if (result?.readmitted) this.retrieval.recheckAllNotes();
    return result;
  }

  private historyVouchesFor(
    content: string,
    newest: ReadonlyMap<string, import("./memory-history.js").MemoryHistoryRow>,
    unsure: (memoryId: string) => boolean,
  ): boolean {
    const parsed = this.parseMemoryNote(content);
    if (!parsed.metadata || parsed.invalidMetadata || parsed.metadata.derivation) return false;
    const id = parsed.metadata.id.toLowerCase();
    const row = newest.get(id);
    // A retired note left the store; a copy put back in its place outside Ave is not re-admitted by its history.
    if (!row || row.op === "deleted" || row.op === "retired" || unsure(id)) return false;
    const title = parsed.content.match(/^#\s+([^\r\n]+)/)?.[1]?.trim();
    if (!title) return false;
    // The body as the save and restore paths digest it: the visible text after the title heading.
    const body = parsed.content.replace(/^#\s+[^\r\n]+(?:\r?\n)*/, "").trim();
    return row.fields?.contentDigest === sha256Text(body)
      && row.fields.title === historyText(title)
      && row.fields.scope === parsed.metadata.scope.type;
  }

  private isMemoryIndexFilename(filename: string): boolean {
    return filename.toLowerCase() === "memory.md";
  }

  private truncateMemoryIndex(content: string): string {
    const byLines = content.split(/\r?\n/).slice(0, 200).join("\n");
    const buf = Buffer.from(byLines, "utf-8");
    if (buf.byteLength <= 25 * 1024) return byLines;
    return buf.subarray(0, 25 * 1024).toString("utf-8");
  }

  private slugify(title: string): string {
    return title
      .toLowerCase()
      .replace(/[^a-z0-9\uac00-\ud7a3\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .slice(0, 60) || "untitled";
  }
}
