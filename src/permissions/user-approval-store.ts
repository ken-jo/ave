// Keep durable glob rules separate from exact decision memory. Identity binds tool/source/trust/cwd and canonical args or an opted-in target; changed target-wide args require re-review except explicit per-tool authority, and exact denies block both reviewer and foreground skip paths (docs/research/sandbox-isolation.md).
// The live gate controls persistence: completed HIGH and mandatory one-shot allows cannot persist, exact denies may. Session decisions stay in memory, persistent decisions use private namespace files and atomic exclusive staging/fsync/rename writes; legacy session rows retain process lifetime.
import { stat } from "node:fs/promises";
import { bindAveHomeFiles } from "../shared/ave-home-authority.js";
import { resolve, dirname, isAbsolute } from "node:path";
import { prepareAuthorityFileDirectory, writeAuthorityFileAtomicAtPath } from "../main/storage/feature-namespace.js";
import { aveHome } from "../shared/ave-home.js";
import { assertAveHomeInputWritable, readAveHomeInput } from "../shared/ave-home-trust.js";
import { matchesMcpToolApprovalMemory, mcpToolApprovalCacheKey, isMcpToolApprovalScope } from "../shared/mcp-tool-approval.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { projectRootKey } from "../shared/project-identity.js";
import { resolvePhysicalFilesystemPath } from "../shared/shell-filesystem-path.js";
import { admitLocalRoute, localFs, rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
import { exactCanonicalStringify } from "../shared/exact-json.js";
import { isRecord } from "../shared/is-record.js";
import type {
  ApprovalMemory,
  PluginReadjudicationEvidence,
  UserApprovalDecision,
  UserApprovalScope,
  UserApprovalVerdict,
} from "../shared/permissions-events.js";
import { isPluginReadjudicationEvidence } from "../shared/permissions-events.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { sessionAuthorityWithheld } from "../shared/turn-extension-policy.js";
import { createSerialQueue } from "../lib/with-file-lock.js";
import { canonicalizePathForMatch, caseFoldForMatch } from "./sensitive-paths.js";
import { captureShellWorkingDirectoryIdentity } from "./shell-working-directory-identity.js";
import { requireRunGrantKey, runGrantKeyOfSession } from "./run-grants.js";

import { assertApprovalPersistenceCurrent, commitApprovalFile, refreshApprovalPersistence, type ApprovalPersistenceGuard } from "./approval-persistence-guard.js";

const FILE_WRITE_TOOLS = ["write_file", "edit_file", "multi_edit", "apply_patch"];
let persistentWrites = createSerialQueue();

export interface UserApprovalEntry {
  // Root conversation identity for newly recorded session decisions.
  sessionId?: string;
  // The template run a `run` decision belongs to. Such a row lives in memory only and is read by that run's stage sessions until the run ends.
  runKey?: string;
  // Host-captured directory for display; never an authority supplied by the UI.
  projectCwd?: string;
  // Legacy entries omit this field and are interpreted as an allow.
  decision?: UserApprovalDecision;
  // ISO 8601 wall-clock time the approval was granted.
  approvedAt: string;
  // "session" and "run" approvals are held in-memory only; "persistent" and "global" are written to disk.
  scope: UserApprovalScope;
  // The reviewer verdict that was shown to the user when they approved.
  verdictAtApproval: UserApprovalVerdict;
  // Historical evidence for an explicit human MEDIUM disposition; never a generic allow.
  readjudication?: PluginReadjudicationEvidence;
  // Host rule risk, separate from a conservative failed-assessment display.
  riskCeilingAtApproval?: UserApprovalVerdict;
  // Optional historical justification. The approval dock does not require renderer-authored prose to record an eligible exact decision.
  nlJustification: string | null;
  // ISO 8601 timestamp when this approval was revoked, or null if active. Revoked entries are retained for audit purposes but treated as absent by lookupApproval.
  revokedAt: string | null;
  // Display metadata — stored alongside the entry so listApprovals can return human-readable tool identity without re-parsing the hash key. Required for PermissionsTab table to show toolName.
  toolName?: string;
  source?: string;
  // Historical input metadata is never granted new authority or returned through approval lists. New entries never persist input text: exact identity is represented solely by the hashed map key so DLP-masked values cannot be recovered through the renderer-readable list API.
  args?: string;
  // trustOrigin component used to compute the entryKey, stored for migration. Optional — absent for entries that did not supply a trustOrigin.
  trustOrigin?: string;
  // approvalCacheKey component used to compute the entryKey, stored for migration. Optional — absent for entries that did not supply an approvalCacheKey.
  approvalCacheKey?: string;
  // Preserve the spelling of a file-write deny even when its policy key folds case.
  fileWriteDenyPath?: string;
  // Which identity the map key was computed under. Absent on rows written before the cache-key identity existed; those are args-identity rows.
  rememberBy?: "key" | "args";
  // sha256 of the canonical args the decision was made on, for target-wide (`rememberBy: "key"`) rows. A hash, never the input: the list API is renderer-readable and the card may have DLP-masked those values.
  argsIdentity?: string;
}

interface ApprovalsFile {
  // Map from entry key → approval entry.
  approvals: Record<string, UserApprovalEntry>;
}

// In-memory session store

// Session-scoped approvals held in-process only. Not written to disk. Cleared on process exit.
const sessionStore = new Map<string, UserApprovalEntry>();
let approvalGeneration = 0;

// Monotonic identity for Store B approval mutations.
export function getUserApprovalGeneration(): string {
  return String(approvalGeneration);
}

export function userApprovalFilePath(): string {
  return resolve(aveHome(), "permissions", "user-approvals.json");
}

// Bind approval identity to trust origin and semantic key as well as tool/args/source so low-trust calls cannot inherit another origin's approval. Canonical JSON hashing removes irrelevant object-key order differences.
export { canonicalStringify } from "../shared/canonical-json.js";

// Capture once before approval display; persistence consumes the frozen identity.
export function captureApprovalWorkingDirectory(executionCwd: string): { path: string; identity: string } {
  if (!isAbsolute(executionCwd)) throw new Error("Approval working directory must be absolute");
  const path = canonicalizePathForMatch(executionCwd);
  return Object.freeze({ path, identity: sha256Hex(caseFoldForMatch(path)) });
}

export function isWindowsFileWriteMemory(memoryKey: string | undefined): boolean {
  return process.platform === "win32" && memoryKey?.startsWith("file-write-path:") === true;
}

export function captureFileWriteApprovalDirectory(executionCwd: string): { path: string; identity: string } | undefined {
  const directory = captureShellWorkingDirectoryIdentity(executionCwd);
  if (directory === undefined || directory.ino === 0n) return undefined;
  return Object.freeze({
    path: directory.realpath,
    identity: sha256Hex(canonicalStringify(["windows-directory", String(directory.dev), String(directory.ino)])),
  });
}

// The identity components of one invocation that Store B keys on, besides tool, args, source, trust origin and working directory: - `key`: the tool's policy `approvalCacheKey`. Under args identity it only narrows the exact-input hash (and it is what pre-v2 rows were hashed with). - `memoryKey`: present only when the tool opted into target-wide memory; it then REPLACES the args as the remembered identity.
export interface ApprovalCacheKeyIdentity {
  readonly key?: string;
  readonly memoryKey?: string;
  /** Original file-write spelling for saved decisions keyed before native binding. */
  readonly legacyFileWritePath?: string;
  /** Retains restrictive argument decisions written before this scope had a policy key. */
  readonly scopeKind?: "mcp-tool";
}

// Build the Store B identity from host-derived values. Every caller goes through this, so a site that carries a policy key but forgot to say what memory does fails here instead of being guessed.
export function approvalCacheKeyIdentity(
  key: string | undefined,
  memory: ApprovalMemory | undefined,
): ApprovalCacheKeyIdentity | undefined {
  if (key !== undefined && key.length === 0) throw new Error("Approval cache key must be non-empty");
  if (memory === undefined) {
    if (key !== undefined) throw new Error("Approval cache key is missing its remembered-identity mode");
    return undefined;
  }
  if (memory.kind === "args") return key === undefined ? undefined : Object.freeze({ key });
  if (memory.kind !== "key" || typeof memory.key !== "string" || memory.key.length === 0) {
    throw new Error("Approval memory key must be non-empty");
  }
  if (memory.scope.kind === "mcp-tool") {
    if (!isMcpToolApprovalScope(memory.scope)) throw new Error("Invalid tool approval scope");
    const suffix = ":" + mcpToolApprovalCacheKey(memory.scope);
    const toolName = key?.endsWith(suffix) ? key.slice(0, -suffix.length) : "";
    if (!matchesMcpToolApprovalMemory({ source: "mcp", toolName, mcpServerId: memory.scope.serverId, approvalCacheKey: key, approvalMemory: memory })) {
      throw new Error("Tool approval memory identity does not match its scope");
    }
  }
  const legacyFileWritePath = memory.scope.kind === "path" && isWindowsFileWriteMemory(memory.key)
    ? memory.scope.path : undefined;
  // Store A still evaluates the original literal policy key. Canonicalize only the Store B identity.
  const cacheKey = legacyFileWritePath !== undefined && key === `write_file:path:${legacyFileWritePath}`
    ? `write_file:path:${projectRootKey(legacyFileWritePath) ?? legacyFileWritePath}` : key;
  return Object.freeze({ ...(cacheKey === undefined ? {} : { key: cacheKey }), memoryKey: memory.key,
    ...(legacyFileWritePath === undefined ? {} : { legacyFileWritePath }),
    ...(memory.scope.kind === "mcp-tool" ? { scopeKind: "mcp-tool" as const } : {}),
  });
}

// Exact input also requires the same tool: different native edits may interpret identical input fields differently.
export function isExactArgsDecision(entry: UserApprovalEntry, args: string, toolName: string): boolean {
  return entry.toolName === toolName && (entry.argsIdentity === undefined || entry.argsIdentity === sha256Hex(args));
}

function scopeToWorkingDirectory(unscopedKey: string, workingDirectoryIdentity?: string): string {
  if (workingDirectoryIdentity === undefined) return unscopedKey;
  if (!/^[a-f0-9]{64}$/.test(workingDirectoryIdentity)) throw new Error("Invalid approval working-directory identity");
  return sha256Hex(canonicalStringify({
    version: "working-directory/v1",
    unscopedKey,
    workingDirectoryIdentity,
  }));
}

// Args identity (v1). Byte-for-byte the formula every entry written before the cache-key identity used, so args-identity rows on disk keep matching.
function argsEntryKey(
  toolName: string,
  args: string,
  source: string,
  trustOrigin?: string,
  approvalCacheKey?: string,
  workingDirectoryIdentity?: string,
): string {
  const components = [toolName, args, source];
  if (trustOrigin) components.push(trustOrigin);
  if (approvalCacheKey) components.push(approvalCacheKey);
  return scopeToWorkingDirectory(sha256Hex(components.join("\0")), workingDirectoryIdentity);
}

// Target-wide identity (v2): the arguments are deliberately absent. The version string keeps this hash space disjoint from argsEntryKey, so a row recorded under the old args+key formula can never be read as a target-wide decision. That is the migration rule: old allows for an opted-in tool stop matching (they only ever covered identical input); old denies are still honoured for their exact input by lookupUserDecision.
function memoryEntryKey(
  toolName: string,
  source: string,
  trustOrigin: string | undefined,
  memoryKey: string,
  workingDirectoryIdentity?: string,
): string {
  const identityTool = source === "builtin" && memoryKey.startsWith("file-write-path:")
    && FILE_WRITE_TOOLS.includes(toolName)
    ? "file-write-path" : toolName;
  return scopeToWorkingDirectory(sha256Hex(canonicalStringify({
    version: "approval-memory-key/v2",
    toolName: identityTool,
    source,
    trustOrigin: trustOrigin || null,
    memoryKey,
  })), workingDirectoryIdentity);
}

// The root resolver identifies a session tree for lifecycle cleanup; it grants no session authority.
type ApprovalConversationRootResolver = (sessionId: string) => string;
const identityConversationRoot: ApprovalConversationRootResolver = (sessionId) => sessionId;
let resolveConversationRoot: ApprovalConversationRootResolver = identityConversationRoot;

export function setApprovalConversationRootResolver(resolver: ApprovalConversationRootResolver): void {
  resolveConversationRoot = resolver;
}

// The root conversation whose lifecycle owns this session.
export function approvalConversationRoot(sessionId: string): string {
  if (!sessionId.trim()) throw new Error("Approval session identity must be non-empty");
  const root = resolveConversationRoot(sessionId);
  if (!root.trim()) throw new Error("Approval root session identity must be non-empty");
  return root;
}

// A user-global exact decision (owner 2026-10-25): the same tool, input and origin in any project. Its own key namespace, so it never collides with a
// legacy unscoped row (those only ever restrict a lookup) or with a project row.
function globalEntryKey(unscopedKey: string): string {
  return sha256Hex(canonicalStringify({ version: "global/v1", key: unscopedKey }));
}

function conversationEntryKey(key: string, sessionId: string): string {
  return sha256Hex(canonicalStringify({ version: "conversation/v1", key, sessionId }));
}

// "Allow for this run" (owner 2026-11-16): the tool's own remember key, scoped to the run instead of a folder. Each stage works in its
// own workspace, so the key carries no working directory; the run is the scope.
function runEntryKey(unscopedKey: string, runKey: string): string {
  return sha256Hex(canonicalStringify({ version: "run/v1", key: unscopedKey, runKey }));
}

function readjudicationEntryKey(key: string, pluginId: string): string {
  return sha256Hex(canonicalStringify({ version: "plugin-readjudication/v1", pluginId, key }));
}

function entryKey(
  toolName: string,
  args: string,
  source: string,
  trustOrigin: string | undefined,
  identity: ApprovalCacheKeyIdentity | undefined,
  workingDirectoryIdentity?: string,
): string {
  return identity?.memoryKey !== undefined
    ? memoryEntryKey(toolName, source, trustOrigin, identity.memoryKey, workingDirectoryIdentity)
    : argsEntryKey(toolName, args, source, trustOrigin, identity?.key, workingDirectoryIdentity);
}

function isApprovalVerdict(value: unknown): value is UserApprovalVerdict {
  return value === "low" || value === "medium" || value === "high";
}
function hasValidRiskProvenance(entry: UserApprovalEntry): boolean {
  return isApprovalVerdict(entry.verdictAtApproval) &&
    (entry.riskCeilingAtApproval === undefined || isApprovalVerdict(entry.riskCeilingAtApproval));
}

// Report corrupt decision memory: readers fail closed to the dock and writers refuse replacement, preserving saved approvals.
export class UserApprovalStoreCorruptError extends Error {
  constructor(readonly filePath: string, detail: string) {
    super(`Saved approvals file ${filePath} is corrupt: ${detail}. Fix or remove the file; its approvals are not in force.`);
    this.name = "UserApprovalStoreCorruptError";
  }
}

async function readApprovalsFile(): Promise<ApprovalsFile> {
  const path = userApprovalFilePath();
  // Saved approvals grant authority, so an unverified file (a refused home's, or one pending review) reads as absent; no field of it restricts anything.
  const input = await readAveHomeInput(path);
  if (input.status !== "trusted") return { approvals: {} };
  const raw = input.bytes.toString("utf8");
  // An empty file holds no data (e.g. a lock placeholder); nothing is lost.
  if (!raw.trim()) return { approvals: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UserApprovalStoreCorruptError(path, "invalid JSON");
  }
  const approvals = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as { approvals?: unknown }).approvals : undefined;
  if (!approvals || typeof approvals !== "object" || Array.isArray(approvals)) {
    throw new UserApprovalStoreCorruptError(path, "missing approvals object");
  }
  return parsed as ApprovalsFile;
}

async function atomicWrite(data: ApprovalsFile, authority?: ApprovalPersistenceGuard): Promise<void> {
  const path = userApprovalFilePath();
  // A run decision ends with its run and is never saved.
  if (Object.values(data.approvals).some((entry) => entry.scope === "run")) throw new Error("A run approval is never written to disk");
  const dir = dirname(path);
  const files = bindAveHomeFiles(path);
  await files.mkdir(dir, { recursive: true, mode: 0o700 });

  // Verify directory permissions haven't drifted. Kept here rather than pushed into the shared writer: this store holds granted approvals, so a widened directory is a finding in its own right, and the shared writer's `chmod` back to 0o700 is best-effort and silent by design.
  const dirStat = await stat(dir);
  if ((dirStat.mode & 0o777) !== 0o700) {
    await files.chmod(dir, 0o700);
  }

// The shared namespace writer owns exclusive random staging, file/directory fsync and rename to prevent symlink redirection.
  if (authority) {
    await prepareAuthorityFileDirectory(path);
    await commitApprovalFile(path, `${JSON.stringify(data, null, 2)}\n`, authority);
  } else {
    await writeAuthorityFileAtomicAtPath(path, `${JSON.stringify(data, null, 2)}\n`);
  }
}

async function mutatePersistentApprovals(
  mutator: (file: ApprovalsFile) => Promise<void> | void,
  authority?: ApprovalPersistenceGuard,
): Promise<void> {
  // The store reads as absent in a refused home; rewriting it from that view would erase the user's file.
  const path = userApprovalFilePath();
  assertAveHomeInputWritable(path);
  return persistentWrites(async () => {
    const file = await readApprovalsFile();
    await mutator(file);
    await atomicWrite(file, authority);
  });
}

// Record a user approval decision. For "session" and "run" scope, stores only in memory (no disk write). A "run" decision is an allow made by a stage session of a live attended template run, keyed to that run. For "persistent" scope, appends to ~/.ave/permissions/user-approvals.json. The IPC caller must bind an allow to a live request whose host snapshot permits persistence. This storage layer does not derive authority from risk.
export async function recordApproval(
  toolName: string,
  args: string,
  source: string,
  entry: {
    decision?: UserApprovalDecision;
    scope: UserApprovalScope;
    verdictAtApproval: UserApprovalVerdict;
    nlJustification: string | null;
    approvedAt?: string;
    trustOrigin?: string;
    approvalCacheKey?: ApprovalCacheKeyIdentity;
    workingDirectoryIdentity?: string;
    riskCeilingAtApproval?: UserApprovalVerdict;
    sessionId?: string;
    projectCwd?: string;
    readjudication?: PluginReadjudicationEvidence;
  },
  authority?: ApprovalPersistenceGuard,
): Promise<void> {
  if (!isApprovalVerdict(entry.verdictAtApproval) ||
      (entry.riskCeilingAtApproval !== undefined && !isApprovalVerdict(entry.riskCeilingAtApproval))) {
    throw new Error("Invalid approval risk provenance");
  }
  if (entry.readjudication !== undefined &&
      (!isPluginReadjudicationEvidence(entry.readjudication) || source !== "plugin" ||
       entry.decision === "deny" || entry.verdictAtApproval !== "medium" ||
       entry.riskCeilingAtApproval !== undefined || entry.approvalCacheKey !== undefined)) {
    throw new Error("Invalid plugin re-adjudication record");
  }
  // A global decision is keyed without the working directory: it applies in every project.
  const exactArgs = entry.readjudication === undefined ? args : exactCanonicalStringify(JSON.parse(args));
  const exactKey = entry.scope === "global"
    ? globalEntryKey(entryKey(toolName, exactArgs, source, entry.trustOrigin, entry.approvalCacheKey))
    : entryKey(toolName, exactArgs, source, entry.trustOrigin, entry.approvalCacheKey, entry.workingDirectoryIdentity);
  const baseKey = entry.readjudication === undefined ? exactKey
    : readjudicationEntryKey(exactKey, entry.readjudication.pluginId);
  if (entry.scope === "global" && entry.projectCwd !== undefined) throw new Error("A global approval names no project");
  if (entry.scope === "run") return recordRunApproval(toolName, args, source, entry, authority);
  if (entry.sessionId !== undefined && entry.scope !== "session") throw new Error("Conversation identity requires session scope");
  // A session approval requires an exact session identity.
  if (entry.scope === "session" && entry.sessionId === undefined) throw new Error("A session approval requires its conversation session");
  if (entry.sessionId !== undefined) approvalConversationRoot(entry.sessionId);
  const approvalSessionId = entry.sessionId;
  const key = approvalSessionId === undefined ? baseKey : conversationEntryKey(baseKey, approvalSessionId);
  const fileWriteDenyPath = entry.decision === "deny" && source === "builtin" && FILE_WRITE_TOOLS.includes(toolName)
    ? entry.approvalCacheKey?.legacyFileWritePath : undefined;
  const full: UserApprovalEntry = {
    ...(fileWriteDenyPath === undefined ? {} : { fileWriteDenyPath }),
    ...(approvalSessionId === undefined ? {} : { sessionId: approvalSessionId }),
    ...(entry.projectCwd === undefined ? {} : { projectCwd: entry.projectCwd }),
    decision: entry.decision ?? "allow",
    approvedAt: entry.approvedAt ?? new Date().toISOString(),
    scope: entry.scope,
    verdictAtApproval: entry.verdictAtApproval,
    ...(entry.readjudication === undefined ? {} : { readjudication: { ...entry.readjudication } }),
    ...(entry.riskCeilingAtApproval === undefined ? {} : { riskCeilingAtApproval: entry.riskCeilingAtApproval }),
    nlJustification: entry.nlJustification,
    revokedAt: null,
    // Store display metadata so listApprovals can surface toolName/source without re-parsing the hash key.
    toolName,
    source,
    // Raw canonical args are intentionally used only for `key` above. Never persist them as metadata: listApprovals is renderer-readable and the approval card may have DLP-masked the same values before display.
    ...(entry.trustOrigin !== undefined ? { trustOrigin: entry.trustOrigin } : {}),
    ...(entry.approvalCacheKey?.key !== undefined ? { approvalCacheKey: entry.approvalCacheKey.key } : {}),
    rememberBy: entry.approvalCacheKey?.memoryKey !== undefined ? "key" : "args",
    ...(entry.approvalCacheKey?.memoryKey !== undefined ? { argsIdentity: sha256Hex(args) } : {}),
  };

  if (entry.scope === "session") {
    await refreshApprovalPersistence(authority);
    assertApprovalPersistenceCurrent(authority);
    sessionStore.set(key, full);
    approvalGeneration += 1;
    return;
  }

  // persistent or global — write to disk
  await mutatePersistentApprovals((file) => {
    file.approvals[key] = full;
  }, authority);
  // Mirror into session cache for fast lookups.
  sessionStore.set(key, full);
  approvalGeneration += 1;
}

// "Allow for this run": an allow for the requesting stage session's run. The run comes from the host's membership record, never from the
// caller, and is checked again after the authority wait: a run that ended meanwhile stores nothing.
async function recordRunApproval(
  toolName: string,
  args: string,
  source: string,
  entry: Parameters<typeof recordApproval>[3],
  authority?: ApprovalPersistenceGuard,
): Promise<void> {
  if ((entry.decision ?? "allow") !== "allow") throw new Error("A run approval is an allow; a deny is saved for the project or everywhere");
  if (entry.readjudication !== undefined) throw new Error("A re-adjudication is not remembered for a run");
  const runKey = requireRunGrantKey(entry.sessionId);
  const key = runEntryKey(entryKey(toolName, args, source, entry.trustOrigin, entry.approvalCacheKey), runKey);
  const full: UserApprovalEntry = {
    runKey,
    decision: "allow",
    approvedAt: entry.approvedAt ?? new Date().toISOString(),
    scope: "run",
    verdictAtApproval: entry.verdictAtApproval,
    ...(entry.riskCeilingAtApproval === undefined ? {} : { riskCeilingAtApproval: entry.riskCeilingAtApproval }),
    nlJustification: entry.nlJustification,
    revokedAt: null,
    toolName,
    source,
    ...(entry.trustOrigin !== undefined ? { trustOrigin: entry.trustOrigin } : {}),
    ...(entry.approvalCacheKey?.key !== undefined ? { approvalCacheKey: entry.approvalCacheKey.key } : {}),
    rememberBy: entry.approvalCacheKey?.memoryKey !== undefined ? "key" : "args",
    ...(entry.approvalCacheKey?.memoryKey !== undefined ? { argsIdentity: sha256Hex(args) } : {}),
  };
  await refreshApprovalPersistence(authority);
  assertApprovalPersistenceCurrent(authority);
  // Nothing is awaited between this check and the write.
  if (requireRunGrantKey(entry.sessionId) !== runKey) throw new Error("The session changed its run while the approval was recorded");
  sessionStore.set(key, full);
  approvalGeneration += 1;
}

function fileWritePolicyPath(entry: UserApprovalEntry): string | undefined {
  const key = entry.approvalCacheKey;
  return typeof key === "string" ? key.match(/^(?:write_file|edit_file|multi_edit):path:(.+)$/u)?.[1] : undefined;
}

function patchPolicyPaths(entry: UserApprovalEntry): string[] | undefined {
  const key = entry.approvalCacheKey;
  const prefix = "apply_patch:";
  if (typeof key !== "string" || !key.startsWith(prefix)
    || (entry.toolName !== undefined && entry.toolName !== "apply_patch")) return undefined;
  try {
    const policy: unknown = JSON.parse(key.slice(prefix.length));
    if (!isRecord(policy) || policy.operation !== "apply_patch" || Object.keys(policy).length !== 2
      || !Array.isArray(policy.paths) || policy.paths.length === 0) return undefined;
    return policy.paths.every((path): path is string =>
      typeof path === "string" && !path.includes("\0") && isAbsolute(path) && resolve(path) === path)
      ? policy.paths : undefined;
  } catch {
    return undefined;
  }
}

function haveDistinctFileIdentities(left: string, right: string): boolean {
  if (left === right) return false;
  try {
    return withLocalityDecision(() => {
      const identify = (path: string) => {
        const native = resolvePhysicalFilesystemPath(path, "", Number.POSITIVE_INFINITY);
        return localFs.statBigint(admitLocalRoute(native).verdict);
      };
      const a = identify(left);
      const b = identify(right);
      return a.isFile() && b.isFile() && a.ino !== 0n && b.ino !== 0n && (a.dev !== b.dev || a.ino !== b.ino);
    });
  } catch (error) {
    rethrowLocalityFailure(error);
    return false;
  }
}

function patchCouldTouchFile(paths: readonly string[], target: string, targetKey: string | undefined): boolean {
  if (targetKey === undefined) return true;
  const couldMatch = (path: string) => !haveDistinctFileIdentities(path, target);
  if (paths.some(path => projectRootKey(path) === targetKey && couldMatch(path))) return true;
  try {
    const nativeKey = projectRootKey(resolvePhysicalFilesystemPath(target, "", Number.POSITIVE_INFINITY));
    return nativeKey === undefined || paths.some(path =>
      projectRootKey(resolvePhysicalFilesystemPath(path, "", Number.POSITIVE_INFINITY)) === nativeKey && couldMatch(path));
  } catch {
    // An unproved path can only prevent reuse.
    return true;
  }
}

function isPotentialFileWriteDeny(
  entry: UserApprovalEntry,
  toolName: string,
  trustOrigin: string | undefined,
  sessionId: string | undefined,
): boolean {
  return entry?.decision === "deny" && !entry.revokedAt
    && (entry.source === undefined || entry.source === "builtin")
    && (entry.toolName === undefined || FILE_WRITE_TOOLS.includes(entry.toolName))
    && (entry.rememberBy !== "args" || entry.toolName === undefined || entry.toolName === toolName)
    && (entry.trustOrigin === undefined || entry.trustOrigin === trustOrigin)
    && (entry.sessionId === undefined || entry.sessionId === sessionId);
}

// Look up an active (non-revoked) approval for the given triple. Fast path: checks the in-memory session store first. For persistent-scoped entries that survived a restart, falls through to the disk file. Returns null when no approval is found or the approval is revoked.
export async function lookupUserDecision(
  toolName: string,
  args: string,
  source: string,
  trustOrigin?: string,
  approvalCacheKey?: ApprovalCacheKeyIdentity,
  executionCwd?: string,
  sessionId?: string,
): Promise<UserApprovalEntry | null> {
  const fileWritePath = source === "builtin" && FILE_WRITE_TOOLS.includes(toolName) ? approvalCacheKey?.legacyFileWritePath : undefined;
  const physicalScope = executionCwd !== undefined && isWindowsFileWriteMemory(approvalCacheKey?.memoryKey);
  const priorDirectoryIdentity = executionCwd === undefined ? undefined : captureApprovalWorkingDirectory(executionCwd).identity;
  const workingDirectoryIdentity = physicalScope
    ? captureFileWriteApprovalDirectory(executionCwd)?.identity
    : priorDirectoryIdentity;
  const key = entryKey(toolName, args, source, trustOrigin, approvalCacheKey, workingDirectoryIdentity);
  // Rows that may only ever restrict this lookup, never allow it: - the unscoped key: existing unscoped denials retain their original scope and precedence; no legacy allow is migrated or widened. - for a target-wide identity, the rows the same invocation has under the args(+policy key) formula. An exact deny saved before the tool opted in keeps blocking; an old allow (identical-input only) is ignored.
  const denyOnlyKeys = new Set<string>();
  const unscopedKey = entryKey(toolName, args, source, trustOrigin, approvalCacheKey);
  if (unscopedKey !== key) denyOnlyKeys.add(unscopedKey);
  if (physicalScope) {
    const priorKey = entryKey(toolName, args, source, trustOrigin, approvalCacheKey, priorDirectoryIdentity);
    denyOnlyKeys.add(priorKey);
    if (sessionId !== undefined) denyOnlyKeys.add(conversationEntryKey(priorKey, sessionId));
  }
  const addDenyKeys = (keyFor: (directory?: string) => string): void => {
    const unscoped = keyFor();
    denyOnlyKeys.add(unscoped);
    denyOnlyKeys.add(globalEntryKey(unscoped));
    for (const directory of new Set([workingDirectoryIdentity, priorDirectoryIdentity])) {
      const scoped = directory === undefined ? unscoped : keyFor(directory);
      denyOnlyKeys.add(scoped);
      if (sessionId !== undefined) denyOnlyKeys.add(conversationEntryKey(scoped, sessionId));
    }
  };
  const fileWriteSuffix = (path: string): string => `:${canonicalStringify({ scope: { kind: "path", path }, executionPlan: null })}`;
  const priorFileWriteKey = fileWritePath === undefined ? undefined
    : memoryEntryKey(toolName, source, trustOrigin, `file-write-path${fileWriteSuffix(fileWritePath)}`);
  const priorFileWriteDenyKey = (entry: UserApprovalEntry, path: string): string => {
    const unscoped = memoryEntryKey(toolName, source, entry.trustOrigin, `file-write-path${fileWriteSuffix(path)}`);
    if (entry.scope === "global") return globalEntryKey(unscoped);
    const project = typeof entry.projectCwd === "string" && isAbsolute(entry.projectCwd)
      ? captureApprovalWorkingDirectory(entry.projectCwd).identity : priorDirectoryIdentity;
    const scoped = scopeToWorkingDirectory(unscoped, project);
    return entry.sessionId === undefined ? scoped : conversationEntryKey(scoped, entry.sessionId);
  };
  const checkedSpellings = new Set<string>();
  const addFileWriteSpelling = (path: string): void => {
    if (checkedSpellings.has(path)) return;
    checkedSpellings.add(path);
    const suffix = fileWriteSuffix(path);
    for (const prefix of ["file-write-path", toolName]) {
      addDenyKeys((directory) => memoryEntryKey(toolName, source, trustOrigin, prefix + suffix, directory));
    }
    if (toolName !== "apply_patch") {
      addDenyKeys((directory) => argsEntryKey(toolName, args, source, trustOrigin, `${toolName}:path:${path}`, directory));
    }
  };
  if (approvalCacheKey?.memoryKey !== undefined) {
    const legacyMemoryKey = approvalCacheKey.memoryKey;
    // Old per-tool path denies remain restrictive; old allows never widen to the shared identity.
    if (source === "builtin" && legacyMemoryKey.startsWith("file-write-path:") && FILE_WRITE_TOOLS.includes(toolName)) {
      const suffix = legacyMemoryKey.slice("file-write-path".length);
      addDenyKeys((directory) => memoryEntryKey(toolName, source, trustOrigin, toolName + suffix, directory));
      if (fileWritePath !== undefined) {
        addFileWriteSpelling(fileWritePath);
        addFileWriteSpelling(fileWritePath.replace(/^[a-z]:/iu, (drive) => drive.toUpperCase()));
        addFileWriteSpelling(fileWritePath.replace(/^[a-z]:/iu, (drive) => drive.toLowerCase()));
      }
    }
    addDenyKeys((directory) => argsEntryKey(toolName, args, source, trustOrigin, approvalCacheKey.key, directory));
    // Server tools had no policy key before per-tool scopes. Preserve those exact denials.
    if (source === "mcp" && approvalCacheKey.scopeKind === "mcp-tool") {
      addDenyKeys((directory) => argsEntryKey(toolName, args, source, trustOrigin, undefined, directory));
    }
  }
  const sessionKey = sessionId === undefined ? undefined : conversationEntryKey(key, sessionId);
  const globalKey = globalEntryKey(unscopedKey);
  const keys = [...denyOnlyKeys, key, globalKey];
  const file = fileWritePath !== undefined || keys.some((candidate) => !sessionStore.has(candidate))
    ? await readApprovalsFile() : undefined;
  let unresolvedDeny = false;
  if (fileWritePath !== undefined) {
    const targetKey = projectRootKey(fileWritePath);
    const candidates = [
      ...sessionStore,
      ...Object.entries(file?.approvals ?? {}).filter(([candidate]) => !sessionStore.has(candidate)),
    ];
    for (const [candidateKey, candidate] of candidates) {
      if (!isPotentialFileWriteDeny(candidate, toolName, trustOrigin, sessionId)) continue;
      const patchPaths = patchPolicyPaths(candidate);
      if (patchPaths !== undefined) {
        unresolvedDeny ||= patchCouldTouchFile(patchPaths, fileWritePath, targetKey);
        continue;
      }
      const savedPath = typeof candidate.fileWriteDenyPath === "string" && isAbsolute(candidate.fileWriteDenyPath)
        ? candidate.fileWriteDenyPath : undefined;
      const spelling = savedPath ?? fileWritePolicyPath(candidate);
      const deniedTarget = projectRootKey(spelling);
      if (deniedTarget !== undefined && targetKey !== undefined && deniedTarget !== targetKey) continue;
      if (spelling !== undefined && haveDistinctFileIdentities(spelling, fileWritePath)) {
        // A folded policy key alone cannot identify the originally denied spelling.
        const foldedWrite = savedPath === undefined && candidate.rememberBy === "key"
          && spelling === deniedTarget && candidate.approvalCacheKey === `write_file:path:${spelling}`;
        if (!foldedWrite || candidateKey === priorFileWriteDenyKey(candidate, spelling)) continue;
      }
      unresolvedDeny = true;
      if (spelling === undefined || checkedSpellings.has(spelling) || deniedTarget !== targetKey) continue;
      try {
        const native = resolvePhysicalFilesystemPath(fileWritePath, "", Number.POSITIVE_INFINITY);
        if (resolvePhysicalFilesystemPath(spelling, "", Number.POSITIVE_INFINITY) === native) addFileWriteSpelling(spelling);
      } catch (error) {
        rethrowLocalityFailure(error);
        // An unproved alias can only prevent reuse.
      }
    }
  }
  const readActive = (candidate: string): UserApprovalEntry | null => {
    const entry = sessionStore.get(candidate) ?? file?.approvals[candidate];
    if (!entry || entry.revokedAt) return null;
    if (entry.decision !== "deny" && Object.hasOwn(entry, "readjudication")) return null;
    // Invalid allow provenance is a miss; exact denies remain restrictive regardless of the historical display risk stored alongside them.
    if (entry.decision !== "deny" && !hasValidRiskProvenance(entry)) return null;
    sessionStore.set(candidate, entry);
    return entry;
  };
  for (const candidate of denyOnlyKeys) {
    const restrictive = readActive(candidate);
    if (restrictive?.decision === "deny") return restrictive;
  }
  // A deny at any scope beats every allow. Among allows the narrower one answers (conversation, then project, then global); since all of them allow,
  // the order only decides which row the hit reports.
  const legacy = readActive(key);
  if (legacy?.decision === "deny") return legacy;
  const global = readActive(globalKey);
  if (global?.decision === "deny") return global;
  const conversation = sessionKey === undefined ? undefined : sessionStore.get(sessionKey);
  const unprovenScope = physicalScope && workingDirectoryIdentity === undefined;
  const withheld = unresolvedDeny || unprovenScope || sessionAuthorityWithheld(sessionId, sessionId === undefined ? undefined : approvalConversationRoot(sessionId));
  // A scheduled wake turn reads only a conversation deny: it does not inherit the conversation's allows.
  if (conversation && !conversation.revokedAt && !Object.hasOwn(conversation, "readjudication")
    && (withheld ? conversation.decision === "deny" : hasValidRiskProvenance(conversation))) return conversation;
  if (unresolvedDeny || unprovenScope) return null;
  // "Allow for this run" (tree node R): read only by a live member of that attended run, after the conversation row and before the saved
  // ones. Every deny was returned above. A turn that inherits no session allows reads none of the run's either.
  const runKey = withheld ? undefined : runGrantKeyOfSession(sessionId);
  const run = runKey === undefined ? undefined : sessionStore.get(runEntryKey(unscopedKey, runKey));
  if (run && run.scope === "run" && run.runKey === runKey && run.decision === "allow" && !run.revokedAt && hasValidRiskProvenance(run)) return run;
  if (legacy) return legacy;
  if (priorFileWriteKey !== undefined) {
    // Only the original spelling can reuse an old allow. The additional spellings above are deny-only.
    const project = priorDirectoryIdentity === undefined ? null
      : readActive(scopeToWorkingDirectory(priorFileWriteKey, priorDirectoryIdentity));
    if (project?.scope === "persistent" && typeof project.projectCwd === "string" && isAbsolute(project.projectCwd)
        && captureFileWriteApprovalDirectory(project.projectCwd)?.identity === workingDirectoryIdentity) return project;
    if (global) return global;
    const everywhere = readActive(globalEntryKey(priorFileWriteKey));
    if (everywhere?.scope === "global") return everywhere;
  }
  return global;
}

/** Exact human re-adjudication memory. Evidence is historical; reuse checks identity and revocation only. */
export async function lookupReadjudicationApproval(
  toolName: string,
  args: string,
  source: string,
  pluginId: string,
  trustOrigin?: string,
  executionCwd?: string,
  sessionId?: string,
): Promise<UserApprovalEntry | null> {
  if (source !== "plugin") return null;
  const exactArgs = exactCanonicalStringify(JSON.parse(args));
  const cwdIdentity = executionCwd === undefined ? undefined : captureApprovalWorkingDirectory(executionCwd).identity;
  const projectKey = readjudicationEntryKey(entryKey(toolName, exactArgs, source, trustOrigin, undefined, cwdIdentity), pluginId);
  const globalKey = readjudicationEntryKey(globalEntryKey(entryKey(toolName, exactArgs, source, trustOrigin, undefined)), pluginId);
  const sessionKey = sessionId === undefined ? undefined : conversationEntryKey(projectKey, sessionId);
  const candidates: { key: string; scope: UserApprovalScope }[] = [
    ...(sessionKey === undefined ? [] : [{ key: sessionKey, scope: "session" as const }]),
    { key: projectKey, scope: "persistent" }, { key: globalKey, scope: "global" },
  ];
  const file = candidates.some(({ key }) => !sessionStore.has(key)) ? await readApprovalsFile() : undefined;
  for (const { key, scope } of candidates) {
    const entry = sessionStore.get(key) ?? file?.approvals[key];
    if (!entry || entry.revokedAt || entry.decision !== "allow" || entry.verdictAtApproval !== "medium" ||
        entry.scope !== scope || entry.riskCeilingAtApproval !== undefined || entry.approvalCacheKey !== undefined ||
        entry.rememberBy !== "args" || !isPluginReadjudicationEvidence(entry.readjudication) ||
        entry.readjudication.pluginId !== pluginId || entry.toolName !== toolName || entry.source !== source) continue;
    if (entry.scope === "session" && (sessionId === undefined || entry.sessionId === undefined ||
        approvalConversationRoot(entry.sessionId) !== approvalConversationRoot(sessionId) ||
        sessionAuthorityWithheld(sessionId, approvalConversationRoot(sessionId)))) continue;
    sessionStore.set(key, entry);
    return entry;
  }
  return null;
}

// Backward-compatible allow-only lookup used by the existing reviewer and foreground memory-skip lanes. Exact denies are deliberately invisible here: the authorization choke point reads them through lookupUserDecision and returns a deny before either auto-allow lane can run.
export async function lookupApproval(
  toolName: string,
  args: string,
  source: string,
  trustOrigin?: string,
  approvalCacheKey?: ApprovalCacheKeyIdentity,
  executionCwd?: string,
  sessionId?: string,
): Promise<UserApprovalEntry | null> {
  const entry = await lookupUserDecision(
    toolName,
    args,
    source,
    trustOrigin,
    approvalCacheKey,
    executionCwd,
    sessionId,
  );
  return entry && (entry.decision ?? "allow") === "allow" ? entry : null;
}

// Revoke an active approval by key triple. Records `revokedAt` on the persistent entry (if present) and evicts from the session cache. Idempotent: no-op if not found.
export async function revokeApproval(
  toolName: string,
  args: string,
  source: string,
  trustOrigin?: string,
  approvalCacheKey?: ApprovalCacheKeyIdentity,
  executionCwd?: string,
): Promise<void> {
  const workingDirectory = executionCwd === undefined ? undefined : isWindowsFileWriteMemory(approvalCacheKey?.memoryKey)
    ? captureFileWriteApprovalDirectory(executionCwd) : captureApprovalWorkingDirectory(executionCwd);
  if (executionCwd !== undefined && workingDirectory === undefined) return;
  const key = entryKey(toolName, args, source, trustOrigin, approvalCacheKey, workingDirectory?.identity);

  // Evict from session store.
  sessionStore.delete(key);

  // Mark revoked on disk (if persistent entry exists).
  await mutatePersistentApprovals((file) => {
    const existing = file.approvals[key];
    if (!existing) return;
    existing.revokedAt = new Date().toISOString();
  });
  approvalGeneration += 1;
}

// Revoke an approval by its raw composite key (as returned by listApprovals). Used by the PermissionsTab UI which receives pre-computed keys from the IPC list response.
export async function revokeApprovalByKey(rawKey: string): Promise<void> {
  const held = sessionStore.get(rawKey)?.scope;
  if (held === "session" || held === "run") {
    sessionStore.delete(rawKey);
    approvalGeneration += 1;
    return;
  }

  await mutatePersistentApprovals((file) => {
    const existing = file.approvals[rawKey];
    if (!existing) return;
    existing.revokedAt = new Date().toISOString();
  });
  sessionStore.delete(rawKey);
  approvalGeneration += 1;
}

// List all approval entries (including revoked) from the persistent store, augmented with the in-memory session-only entries. Returned entries include the composite key so the UI can pass it back for targeted revocation.
export type UserApprovalListEntry = {
  projectCwd?: string;
  sessionId?: string;
  key: string;
  decision?: UserApprovalDecision;
  approvedAt: string;
  scope: UserApprovalScope;
  verdictAtApproval: UserApprovalVerdict;
  nlJustification: string | null;
  revokedAt: string | null;
  toolName?: string;
  source?: string;
};

function projectApprovalForList(key: string, entry: UserApprovalEntry): UserApprovalListEntry {
  return {
    ...(entry.projectCwd === undefined ? {} : { projectCwd: entry.projectCwd }),
    ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
    key,
    ...(entry.decision === undefined ? {} : { decision: entry.decision }),
    approvedAt: entry.approvedAt,
    scope: entry.scope,
    verdictAtApproval: entry.verdictAtApproval,
    nlJustification: entry.nlJustification,
    revokedAt: entry.revokedAt,
    ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
    ...(entry.source === undefined ? {} : { source: entry.source }),
  };
}

// Forget the "This session" approvals of a conversation that ended (owner 2026-10-25: session scope dies with the session). Returns how many were dropped.
// A child ends only its own rows; a root ends the whole tree.
export function dropSessionApprovals(sessionId: string): number {
  const root = approvalConversationRoot(sessionId);
  let dropped = 0;
  for (const [key, entry] of sessionStore) {
    if (entry.scope === "session" && entry.sessionId !== undefined && (entry.sessionId === sessionId
      || (root === sessionId && approvalConversationRoot(entry.sessionId) === root))) {
      sessionStore.delete(key);
      dropped += 1;
    }
  }
  if (dropped > 0) approvalGeneration += 1;
  return dropped;
}

// "Allow for this run" ends with its run (owner 2026-11-16): the run engine drops the run's rows when the run is over. Returns how many were dropped.
export function dropRunApprovals(runKey: string): number {
  let dropped = 0;
  for (const [key, entry] of sessionStore) {
    if (entry.scope === "run" && entry.runKey === runKey) {
      sessionStore.delete(key);
      dropped += 1;
    }
  }
  if (dropped > 0) approvalGeneration += 1;
  return dropped;
}

// Session and run rows remain inspectable and revocable when the disk file is corrupt.
export function listSessionApprovals(): UserApprovalListEntry[] {
  return [...sessionStore.entries()]
    .filter(([, entry]) => entry.scope === "session" || entry.scope === "run")
    .map(([key, entry]) => projectApprovalForList(key, entry));
}

export async function listApprovals(): Promise<UserApprovalListEntry[]> {
  const file = await readApprovalsFile();

  const result: UserApprovalListEntry[] = Object.entries(
    file.approvals,
  ).map(([key, entry]) => projectApprovalForList(key, entry));

  // Include session-only entries not persisted to disk.
  for (const row of listSessionApprovals()) {
    if (!file.approvals[row.key]) result.push(row);
  }

  return result;
}

// Read all persistent approvals (raw file contents). Exported for audit access.
export async function readApprovals(): Promise<ApprovalsFile> {
  return readApprovalsFile();
}

// Test helpers

// Resetting the write chain isolates later tests but cannot cancel in-flight writes. Public mutation promises already await atomic persistence; no drain helper is needed.
export function __resetSessionStoreForTest(): void {
  if (sessionStore.size > 0) approvalGeneration += 1;
  sessionStore.clear();
  resolveConversationRoot = identityConversationRoot;
  persistentWrites = createSerialQueue();
}
