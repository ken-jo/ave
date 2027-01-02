import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { openFeatureNamespace, writeFileAtomicAtPath, writeNewNamespaceFile } from "../main/storage/feature-namespace.js";
import { sameFileIdentity } from "../lib/file-identity.js";
import { renameFile, renameFileOnce, retryOnFileLock } from "../lib/transient-fs-lock-retry.js";
import { CODE_CHECKPOINT_POLICY } from "../shared/code-rewind.js";
import { FILE_MENTION_REFERENCE_POLICY } from "../shared/file-mention-reference.js";
import { countFileChangeLines } from "../shared/file-change-counts.js";
import type { TurnChangeReview, TurnReviewDecision, TurnReviewError, TurnReviewResult } from "../shared/turn-change-review.js";
import { buildRuntimeAllowedDirectories } from "../permissions/allowed-directories.js";
import { sealTargets, TargetIdentityChangedError, type TargetSeal } from "../permissions/target-seal.js";
import { isLocalityFailure, rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
import { assertReadableFilePath } from "../tools/file-read-core.js";
import { ensureFileAccess } from "../tools/file-access-policy.js";
import { isTerminalReviewUnavailable, readTerminalReviewText, terminalFileEvidence, withOwnedWrites } from "../main/terminal/changed-file-evidence.js";
import { resolvePhysicalFilesystemPath } from "../shared/shell-filesystem-path.js";
import { currentAgentObservationIdentity, observeAgentDocumentMutation } from "../tools/agent-observation-context.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { createLogger } from "../lib/logger.js";
import { countTurnReviewLines, planTurnReviewHunks, type TurnReviewHunkPlan } from "./turn-review-diff.js";
import { hostPlatform } from "../shared/platform.js";

const log = createLogger("code-checkpoints");
const namespace = openFeatureNamespace("code-checkpoints", undefined, { role: "ordinary" });
const FILE_NAME = "turns.json";
const IMAGE_NAME_PATTERN = /^image-[a-f0-9-]{36}\.json$/;
const QuarantineManifestSchema = z.array(z.string().regex(IMAGE_NAME_PATTERN));
const HashSchema = z.string().regex(/^[a-f0-9]{64}$/).nullable();
const ChangeSchema = z.object({
  path: z.string().refine(isAbsolute),
  before: z.string().max(Math.ceil(CODE_CHECKPOINT_POLICY.maxFileBytes / 3) * 4)
    .refine((value) => Buffer.byteLength(value, "base64") <= CODE_CHECKPOINT_POLICY.maxFileBytes
      && Buffer.from(value, "base64").toString("base64") === value).nullable(),
  mode: z.number().int().min(0).max(0o777),
  afterHash: HashSchema,
});
/** Kept-hunk keys are small, but a turn's list is still bounded so the ledger cannot grow without limit. */
const MAX_KEPT_HUNKS = 5_000;
const TurnSchema = z.object({
  sessionId: z.string(),
  messageId: z.string(),
  unavailable: z.boolean(),
  consumed: z.boolean(),
  changes: z.array(ChangeSchema),
  /** Keys of the hunks the person kept in this turn's review; absent until the first keep. */
  kept: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(MAX_KEPT_HUNKS).optional(),
});
const LedgerSchema = z.array(TurnSchema).max(CODE_CHECKPOINT_POLICY.maxTurns);
const StoredChangeSchema = ChangeSchema.omit({ before: true }).extend({
  before: z.string().regex(IMAGE_NAME_PATTERN).nullable(),
  beforeHash: HashSchema,
  storageBytes: z.number().int().min(0).max(CODE_CHECKPOINT_POLICY.maxStorageBytes),
  addedLines: z.number().int().min(0).max(CODE_CHECKPOINT_POLICY.maxFileBytes).optional(),
  removedLines: z.number().int().min(0).max(CODE_CHECKPOINT_POLICY.maxFileBytes).optional(),
  /** Present while a step that takes the file from this content to `afterHash` is not known to be finished. */
  from: HashSchema.optional(),
});
const StoredTurnSchema = TurnSchema.extend({ changes: z.array(StoredChangeSchema) });
const STAGED_NAME_PATTERN = /^\.ave-restore-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const IndexSchema = z.object({
  version: z.literal(2),
  turns: z.array(StoredTurnSchema),
  /** Replacement files written beside their targets; listed before they exist, so one left by an ended app is removed. */
  staged: z.array(z.string().refine((path) => isAbsolute(path) && STAGED_NAME_PATTERN.test(basename(path)))).optional(),
});
type Change = z.infer<typeof ChangeSchema>;
type StoredChange = z.infer<typeof StoredChangeSchema>;
type Turn = z.infer<typeof StoredTurnSchema>;
interface TurnIdentity { sessionId: string; messageId: string }
/** `holders`: the turn itself while it runs, and every helper that records into it. */
interface ActiveTurn extends TurnIdentity { holders: number; dir: string; unavailable: boolean; deleted: boolean; admitted: boolean; automaticWritesBlocked: boolean }
interface DeferredSession {
  dir: string;
  sessionId: string;
  turns: Map<string, boolean>;
}
const turnContext = new AsyncLocalStorage<ActiveTurn>();
const requiredCheckpointContext = new AsyncLocalStorage<boolean>();
const inFlight = new Set<ActiveTurn>();
const liveChildren = new Map<string, number>();
/** Those of {@link liveChildren} whose edits no turn records. */
const unrecordedChildren = new Map<string, number>();
const pendingUnavailable = new Map<string, DeferredSession>();
/**
 * Steps known to be finished since the last ledger write, with their line counts. They reach the disk with the next write;
 * after an app that ended before it, the file itself tells whether the step happened.
 */
const finishedSteps = new Map<string, { dir: string; addedLines?: number; removedLines?: number }>();
/** The staged files of this process, with the ledger directory that lists them. */
const stagedFiles = new Map<string, string>();
const stepKey = (turn: TurnIdentity, change: StoredChange): string =>
  JSON.stringify([namespace.dir, turn.sessionId, turn.messageId, change.path, change.before, change.beforeHash, change.afterHash]);

/** Records that the file is about to go from what the change describes now to `to`. Save the ledger before touching the file. */
function beginStep(change: StoredChange, to: string | null): void {
  change.from = change.afterHash;
  change.afterHash = to;
  // The recorded counts described the old content; the review recomputes them from the files.
  delete change.addedLines;
  delete change.removedLines;
}

function finishStep(turn: TurnIdentity, change: StoredChange): void {
  delete change.from;
  finishedSteps.set(stepKey(turn, change), { dir: namespace.dir });
}

/**
 * Closes every open step. One that no running code finished was cut off, and the file tells what became of it: its result
 * means it happened, the content from before means it did not. With anything else in the file the step stays open and undo refuses.
 */
async function settleSteps(turns: Turn[]): Promise<boolean> {
  let settled = false;
  for (const turn of turns) {
    for (const change of turn.changes) {
      const finished = finishedSteps.get(stepKey(turn, change));
      if (finished) {
        delete change.from;
        if (finished.addedLines !== undefined) change.addedLines = finished.addedLines;
        if (finished.removedLines !== undefined) change.removedLines = finished.removedLines;
      }
      if (change.from === undefined) continue;
      const file = await snapshot(change.path).catch(() => undefined);
      const current = file && hash(file.bytes);
      if (current === undefined || (current !== change.from && current !== change.afterHash)) continue;
      change.afterHash = current;
      delete change.from;
      settled = true;
    }
  }
  return settled;
}

/**
 * At an ordinary quit: a person's edit outside a turn has no later ledger write that would record it as finished.
 * Bounded, because a file change stuck in the system holds the queue and the steps of the quit after this one must still
 * run. A mark that is not saved is settled from the file at the next use.
 */
export async function saveFinishedCheckpointSteps(waitMs = 1_000): Promise<void> {
  if (finishedSteps.size === 0) return;
  const saved = exclusive(async () => { await save(await load()); })
    .catch((error: unknown) => log.warn("finished checkpoint steps were not saved: %s", (error as Error).message));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"timed-out">((done) => { timer = setTimeout(() => done("timed-out"), waitMs); });
  if (await Promise.race([saved, limit]) === "timed-out") log.warn("finished checkpoint steps were not saved within %d ms", waitMs);
  clearTimeout(timer);
}

function stagedPathFor(path: string): string {
  const staged = join(dirname(path), `.ave-restore-${randomUUID()}`);
  stagedFiles.set(staged, namespace.dir);
  return staged;
}

/** Removes the listed staged files that no running code owns. One that cannot be removed stays listed for the next start. */
async function removeLeftStagedFiles(listed: readonly string[]): Promise<boolean> {
  let removed = false;
  for (const path of listed) {
    if (stagedFiles.has(path)) continue;
    try {
      if ((await lstat(path)).isFile()) { await unlink(path); removed = true; }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      stagedFiles.set(path, namespace.dir);
      log.warn("a staged copy could not be removed: %s", (error as Error).message);
    }
  }
  return removed;
}
export function _pendingUnavailableCountForTest(sessionId: string): number {
  return pendingUnavailable.get(childKey(sessionId))?.turns.size ?? 0;
}
let queue: Promise<unknown> = Promise.resolve();

class InvalidCheckpointStorageError extends Error {}

class CodeCheckpointRequiredError extends Error {
  constructor(cause?: unknown) { super("Code checkpoint unavailable; retry with explicit approval", { cause }); }
}

function requireAvailableCheckpoint(identity: ActiveTurn | undefined): void {
  if (requiredCheckpointContext.getStore() === true
    && (!identity || identity.deleted || identity.unavailable || identity.automaticWritesBlocked || !identity.admitted || identity.dir !== namespace.dir)) {
    throw new CodeCheckpointRequiredError();
  }
}

function blockAutomaticWrites(identity: ActiveTurn, cause?: unknown): never {
  identity.automaticWritesBlocked = true;
  throw new CodeCheckpointRequiredError(cause);
}

/** Automatic edits require rewind at the actual mutation boundary, too. */
export async function withRequiredCodeCheckpoint<T>(run: () => Promise<T>): Promise<T> {
  return requiredCheckpointContext.run(true, async () => {
    requireAvailableCheckpoint(turnContext.getStore());
    return run();
  });
}

function childKey(sessionId: string, dir = namespace.dir): string {
  return `${dir}\0${sessionId}`;
}

function downgrade(turn: TurnIdentity & { unavailable: boolean }, reason: string): void {
  if (!turn.unavailable) log.warn("checkpoint unavailable: %s/%s: %s", turn.sessionId, turn.messageId, reason);
  turn.unavailable = true;
}

function deferUnavailable(active: ActiveTurn, error: unknown): void {
  downgrade(active, `read error: ${(error as Error).message}`);
  const key = childKey(active.sessionId, active.dir);
  let pending = pendingUnavailable.get(key);
  if (!pending) {
    pending = { dir: active.dir, sessionId: active.sessionId, turns: new Map() };
    pendingUnavailable.set(key, pending);
  }
  pending.turns.set(active.messageId, active.admitted || pending.turns.get(active.messageId) === true);
  // Evicting the oldest placeholder is safe because every restore reaching it also contains a newer refusal.
  if (pending.turns.size > CODE_CHECKPOINT_POLICY.maxSessionTurns) pending.turns.delete(pending.turns.keys().next().value!);
}

function exclusive<T>(run: () => Promise<T>): Promise<T> {
  const result = queue.then(run);
  queue = result.catch(() => undefined);
  return result;
}

function hash(bytes: Buffer | null): string | null {
  return bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
}

async function verifyNamespace(): Promise<void> {
  try {
    const info = await lstat(namespace.dir);
    if (!info.isDirectory() || info.isSymbolicLink()
      || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
      throw new InvalidCheckpointStorageError("Code checkpoint namespace is invalid");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function readStorage(name: string, maxBytes = CODE_CHECKPOINT_POLICY.maxStorageBytes): Promise<unknown> {
  await verifyNamespace();
  const path = join(namespace.dir, name);
  const pathInfo = await lstat(path, { bigint: true });
  if (!pathInfo.isFile() || pathInfo.isSymbolicLink()) throw new InvalidCheckpointStorageError("Code checkpoint storage is invalid");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!sameFileIdentity(pathInfo, await handle.stat({ bigint: true }))) throw new InvalidCheckpointStorageError("Code checkpoint storage identity changed");
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes
      || (typeof process.getuid === "function" && info.uid !== process.getuid())
      || !hostPlatform.mode.is(info.mode, 0o777, 0o600)) {
      throw new InvalidCheckpointStorageError("Code checkpoint storage is invalid");
    }
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

async function quarantineLedger(): Promise<void> {
  log.warn("checkpoint quarantine: invalid ledger");
  await verifyNamespace();
  const backupName = `${FILE_NAME}.corrupt-${Date.now()}-${randomUUID()}.bak`;
  const images = (await readdir(namespace.dir)).filter((name) => IMAGE_NAME_PATTERN.test(name));
  await namespace.writeJson(`${backupName}.images.json`, images);
  const backup = join(namespace.dir, backupName);
  await renameFile(join(namespace.dir, FILE_NAME), backup);
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    const info = await lstat(backup, { bigint: true });
    if (info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid())) {
      const handle = await open(backup, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!sameFileIdentity(info, await handle.stat({ bigint: true }))) throw new Error("Code checkpoint storage identity changed");
        await handle.chmod(0o600);
      } finally { await handle.close(); }
    }
  }
  for (const active of inFlight) if (active.dir === namespace.dir && active.admitted) downgrade(active, "invalid ledger");
}

/**
 * A new file under a name nobody knows yet, so it needs no staging. Its folder is not forced here: the ledger that names it
 * is saved after it into the same folder, and that save forces the folder before any change is made.
 */
async function storeImage(bytes: Buffer | null): Promise<Pick<StoredChange, "before" | "beforeHash" | "storageBytes">> {
  if (bytes === null) return { before: null, beforeHash: null, storageBytes: 0 };
  const before = `image-${randomUUID()}.json`;
  const encoded = bytes.toString("base64");
  try { await writeNewNamespaceFile(namespace, before, Buffer.from(`${JSON.stringify(encoded)}\n`)); }
  catch (error) {
    await retryOnFileLock(() => unlink(join(namespace.dir, before)))
      .catch((cleanup: NodeJS.ErrnoException) => { if (cleanup.code !== "ENOENT") log.warn("checkpoint image cleanup failed: %s", cleanup.message); });
    throw error;
  }
  return { before, beforeHash: hash(bytes), storageBytes: Buffer.byteLength(encoded) + 3 };
}

async function hydrate(change: StoredChange): Promise<Change> {
  const before = change.before === null ? null : ChangeSchema.shape.before.parse(
    await readStorage(change.before, Math.ceil(CODE_CHECKPOINT_POLICY.maxFileBytes / 3) * 4 + 3),
  );
  if (hash(before === null ? null : Buffer.from(before, "base64")) !== change.beforeHash) {
    throw new Error("Code checkpoint image is invalid");
  }
  return { ...change, before };
}

async function loadLedger(readOnly = false): Promise<Turn[]> {
  let parsed: unknown;
  try { parsed = await retryOnFileLock(() => readStorage(FILE_NAME)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    if (!(error instanceof SyntaxError || error instanceof InvalidCheckpointStorageError)) throw error;
    if (readOnly) throw error;
    // Preserve damaged evidence; never trust its restore ranges.
    await quarantineLedger();
    return [];
  }
  const index = Array.isArray(parsed) ? LedgerSchema.safeParse(parsed) : IndexSchema.safeParse(parsed);
  if (!index.success) {
    if (readOnly) throw new InvalidCheckpointStorageError("Code checkpoint ledger is invalid");
    await quarantineLedger();
    return [];
  }
  if (!Array.isArray(index.data)) {
    const settled = await settleSteps(index.data.turns);
    if (readOnly) return index.data.turns;
    const removed = await removeLeftStagedFiles(index.data.staged ?? []);
    // Keep the answer: the same file may hold something else the next time it is looked at.
    if (settled || removed) {
      await save(index.data.turns).catch((error: unknown) => log.warn("settled checkpoint steps were not saved: %s", (error as Error).message));
    }
    return index.data.turns;
  }
  const turns: Turn[] = [];
  const images: string[] = [];
  try {
    const legacy = index.data;
    for (const turn of legacy) {
      const changes: StoredChange[] = [];
      for (const change of turn.changes) {
        const image = await storeImage(change.before === null ? null : Buffer.from(change.before, "base64"));
        if (image.before) images.push(image.before);
        changes.push({ ...change, ...image });
      }
      turns.push({ ...turn, changes });
    }
    await save(turns);
    return turns;
  } catch (error) {
    // A writer can report a durability error after its index rename committed.
    const untouched = await readStorage(FILE_NAME).then((current) => JSON.stringify(current) === JSON.stringify(parsed), () => false);
    if (untouched) await Promise.all(images.map((name) => retryOnFileLock(() => unlink(join(namespace.dir, name)))));
    throw error;
  }
}

async function load(): Promise<Turn[]> {
  const turns = await loadLedger();
  for (const pending of pendingUnavailable.values()) {
    if (pending.dir !== namespace.dir) continue;
    for (const [messageId, admitted] of pending.turns) {
      const existing = turns.find((turn) => turn.sessionId === pending.sessionId && turn.messageId === messageId);
      if (!existing) {
        if (admitted) {
          for (const turn of turns.filter((turn) => turn.sessionId === pending.sessionId)) downgrade(turn, "pruned record");
        }
        turns.push({ sessionId: pending.sessionId, messageId, unavailable: true, consumed: false, changes: [] });
      } else {
        downgrade(existing, "read error");
        existing.changes = [];
      }
    }
  }
  return turns;
}

async function sweepImages(turns: Turn[]): Promise<void> {
  const names = await readdir(namespace.dir);
  const retained = new Set(turns.flatMap((turn) => turn.changes.map((change) => change.before)));
  const evidence: Array<{ backup: string; images: string[]; bytes: number }> = [];
  const imageSizes = new Map<string, number>();
  const remove = async (name: string) => retryOnFileLock(() => unlink(join(namespace.dir, name)))
    .catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  const discard = async (backup: string) => {
    await remove(backup);
    await remove(`${backup}.images.json`);
  };
  for (const backup of names.filter((name) => name.startsWith(`${FILE_NAME}.corrupt-`) && name.endsWith(".bak")).sort()) {
    try {
      const images = QuarantineManifestSchema.parse(await retryOnFileLock(() => readStorage(`${backup}.images.json`)));
      const info = await lstat(join(namespace.dir, backup));
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Code checkpoint backup is invalid");
      for (const image of images) {
        if (!imageSizes.has(image) && names.includes(image)) imageSizes.set(image, (await lstat(join(namespace.dir, image))).size);
      }
      evidence.push({ backup, images, bytes: info.size + (await lstat(join(namespace.dir, `${backup}.images.json`))).size });
    } catch (error) {
      // Unverifiable evidence must not disable collection.
      log.warn("checkpoint quarantine discarded: %s", (error as Error).message);
      await discard(backup);
    }
  }
  const evidenceBytes = () => evidence.reduce((sum, entry) => sum + entry.bytes, 0)
    + [...new Set(evidence.flatMap((entry) => entry.images))].reduce((sum, image) => sum + (imageSizes.get(image) ?? 0), 0);
  while (evidenceBytes() > CODE_CHECKPOINT_POLICY.maxQuarantineBytes) await discard(evidence.shift()!.backup);
  for (const entry of evidence) for (const image of entry.images) retained.add(image);
  for (const name of names) {
    if (name.startsWith(`${FILE_NAME}.corrupt-`) && name.endsWith(".bak.images.json")
      && !names.includes(name.slice(0, -".images.json".length))) await remove(name);
  }
  for (const name of names) {
    if (IMAGE_NAME_PATTERN.test(name) && !retained.has(name)) await remove(name);
  }
}

function ledgerStorageBytes(turns: Turn[]): number {
  return Buffer.byteLength(JSON.stringify({ version: 2, turns }, null, 2) + "\n")
    + turns.reduce((total, turn) => total + turn.changes.reduce((sum, change) => sum + change.storageBytes, 0), 0);
}

async function save(turns: Turn[], retained?: Turn): Promise<void> {
  // Prune only the target session for session limits; shared quotas prune globally without breaking surviving ranges.
  for (;;) {
    // Insertion order preserves the first overfull session and the oldest eligible turn.
    const sessions = new Map<string, { oldest: number; count: number }>();
    for (const [index, turn] of turns.entries()) {
      const session = sessions.get(turn.sessionId);
      if (session) session.count++;
      else sessions.set(turn.sessionId, { oldest: index, count: 1 });
    }
    const candidates = [...sessions.values()];
    const overfull = candidates.find(({ count }) => count > CODE_CHECKPOINT_POLICY.maxSessionTurns);
    const bytes = ledgerStorageBytes(turns);
    if (!overfull && turns.length <= CODE_CHECKPOINT_POLICY.maxTurns && bytes <= CODE_CHECKPOINT_POLICY.maxStorageBytes) break;
    const active = [...inFlight].filter((turn) => turn.dir === namespace.dir);
    const victim = (overfull ? [overfull] : candidates).find(({ oldest: index }) =>
      !active.some((turn) => turn.sessionId === turns[index].sessionId && turn.messageId === turns[index].messageId),
    );
    if (!victim) {
      if (bytes > CODE_CHECKPOINT_POLICY.maxStorageBytes && retained?.changes.length) {
        downgrade(retained, "storage limit");
        retained.changes = [];
        continue;
      }
      break; // Pinned metadata is pruned when its turns settle.
    }
    turns.splice(victim.oldest, 1);
  }
  await verifyNamespace();
  const staged = [...stagedFiles].filter(([, dir]) => dir === namespace.dir).map(([path]) => path);
  // loadLedger owns validation, quarantine and migration of this bounded
  // store. A legacy ledger may exceed the generic home input limit. Do not
  // synchronously parse it a second time while committing the new index.
  const body = JSON.stringify({ version: 2, turns, ...(staged.length > 0 ? { staged } : {}) }, null, 2);
  await writeFileAtomicAtPath(join(namespace.dir, FILE_NAME), `${body}\n`);
  for (const [key, pending] of pendingUnavailable) if (pending.dir === namespace.dir) pendingUnavailable.delete(key);
  for (const [key, step] of finishedSteps) if (step.dir === namespace.dir) finishedSteps.delete(key);
  await sweepImages(turns).catch((error: unknown) => log.warn("checkpoint image cleanup failed: %s", (error as Error).message));
}

/** Resolve an absent leaf through its existing ancestors without following it later. */
async function canonicalPath(path: string): Promise<string> {
  const parent = dirname(path);
  try { return join(await realpath(parent), basename(path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
    return join(await canonicalPath(parent), basename(path));
  }
}

/**
 * The realpath-native identity the recorder keys a mutation on
 * (`checkpointMutation` → `canonicalPath(resolve(effect.path))`). The
 * availability pre-check must be fed the SAME spelling: the permission matching
 * form (`canonicalizePathForMatch`) lowercases the win32 drive letter, so
 * `resolve()` yields `c:\…` while realpath yields `C:\…` and the identity
 * compare in `isCodeCheckpointAvailable` never matches — every win32 in-project
 * write is wrongly judged unrecoverable. Computed at the call site so the
 * compare itself stays unchanged.
 */
export async function checkpointMutationIdentity(filePath: string): Promise<string> {
  const resolved = resolve(filePath);
  // canonicalPath rethrows non-ENOENT realpath errors (ENOTDIR, EACCES, ELOOP,
  // EPERM). Returning the pre-canonical path on error lets that same error
  // resurface inside isCodeCheckpointAvailable's own guard, where it is caught
  // and degraded to "unavailable" (an ask) — the graceful path this used to take
  // when the matching form was passed straight in.
  try { return await canonicalPath(resolved); }
  catch { return resolved; }
}

async function snapshot(path: string, seal?: TargetSeal): Promise<{ bytes: Buffer | null; mode: number }> {
  // Refuse changed parent links, file links and special files, including dangling links.
  seal?.verify();
  if (await canonicalPath(path) !== path) throw new Error("Code checkpoint path changed");
  seal?.verify();
  let pathInfo;
  try { pathInfo = await lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { bytes: null, mode: 0o600 };
    throw error;
  }
  if (!pathInfo.isFile() || pathInfo.isSymbolicLink() || pathInfo.nlink !== 1n) {
    throw new Error("Code checkpoint requires an unlinked regular file");
  }
  seal?.verify();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    seal?.verify();
    if (!sameFileIdentity(pathInfo, await handle.stat({ bigint: true }))) throw new Error("Code checkpoint file identity changed");
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > CODE_CHECKPOINT_POLICY.maxFileBytes) {
      throw new Error("Code checkpoint requires a regular file within the size limit");
    }
    // A bounded read even when another process grows the open inode.
    const bytes = Buffer.alloc(Math.min(info.size + 1, CODE_CHECKPOINT_POLICY.maxFileBytes + 1));
    let length = 0;
    while (length < bytes.length) {
      seal?.verify();
      const read = await handle.read(bytes, length, bytes.length - length, length);
      if (read.bytesRead === 0) break;
      length += read.bytesRead;
    }
    const after = await handle.stat();
    seal?.verify();
    const pathAfter = await lstat(path, { bigint: true });
    if (length !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs
      || pathAfter.mtimeNs !== pathInfo.mtimeNs || pathAfter.ctimeNs !== pathInfo.ctimeNs) {
      throw new Error("Code checkpoint file changed during capture");
    }
    if (!pathAfter.isFile() || pathAfter.isSymbolicLink() || pathAfter.nlink !== 1n || !sameFileIdentity(pathInfo, pathAfter)) {
      throw new Error("Code checkpoint file identity changed");
    }
    return { bytes: Buffer.from(bytes.subarray(0, length)), mode: info.mode & 0o777 };
  } finally { await handle.close(); }
}

export async function withCodeCheckpoint<T>(identity: TurnIdentity, run: () => Promise<T>): Promise<T> {
  const active: ActiveTurn = { ...identity, holders: 1, dir: namespace.dir, unavailable: false, deleted: false, admitted: false, automaticWritesBlocked: false };
  if (unrecordedChildren.has(childKey(identity.sessionId))) downgrade(active, "child alive");
  inFlight.add(active);
  try {
    await exclusive(async () => {
      const turns = await load();
      active.admitted = true;
      const existing = turns.find((turn) => turn.sessionId === identity.sessionId && turn.messageId === identity.messageId);
      if (!existing) turns.push({ ...identity, unavailable: active.unavailable, consumed: false, changes: [] });
      else if (active.unavailable) { downgrade(existing, "child alive"); existing.changes = []; }
      await save(turns, existing ?? turns[turns.length - 1]);
    }).catch((error: unknown) => deferUnavailable(active, error));
    return await turnContext.run(active, run);
  } finally {
    releaseTurn(active);
    // Settling only prunes what this turn pinned; a failure must not replace the turn's own result.
    await exclusive(async () => { const turns = await load(); await save(turns); })
      .catch((error: unknown) => log.warn("code-checkpoints: settle after turn failed: %s", (error as Error).message));
  }
}

/** Cheap admission estimate; originals and stored images are verified at the mutation boundary. */
export async function isCodeCheckpointAvailable(paths: readonly string[]): Promise<boolean> {
  const identity = turnContext.getStore();
  if (!identity || !identity.admitted || identity.deleted || identity.unavailable || identity.automaticWritesBlocked
    || identity.dir !== namespace.dir || paths.length === 0) return false;
  return exclusive(async () => {
    try {
      const turns = await loadLedger(true);
      const turn = turns.find((item) => item.sessionId === identity.sessionId && item.messageId === identity.messageId);
      if (!turn || turn.unavailable || turn.consumed || identity.unavailable || identity.deleted || identity.automaticWritesBlocked) return false;
      let projectedBytes = ledgerStorageBytes(turns);
      for (const path of new Set(paths.map((value) => resolve(value)))) {
        if (await canonicalPath(path) !== path) return false;
        let bytes = 0;
        try {
          const info = await lstat(path);
          if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1
            || info.size > CODE_CHECKPOINT_POLICY.maxFileBytes) return false;
          bytes = Math.ceil(info.size / 3) * 4 + 3;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        projectedBytes += bytes
          + Buffer.byteLength(path) + 512;
        if (projectedBytes > CODE_CHECKPOINT_POLICY.maxStorageBytes) return false;
      }
      return !identity.unavailable && !identity.deleted && !identity.automaticWritesBlocked;
    } catch (error) {
      log.warn("checkpoint admission unavailable: %s", (error as Error).message);
      return false;
    }
  });
}

async function makeUnavailable(turns: Turn[], identity: ActiveTurn, reason: string): Promise<void> {
  // Missing records are a gap in every earlier restore range for this session.
  const turn = turns.find((item) => item.sessionId === identity.sessionId && item.messageId === identity.messageId);
  downgrade(identity, turn ? reason : "pruned record");
  for (const item of turn ? [turn] : turns.filter((item) => item.sessionId === identity.sessionId)) {
    downgrade(item, turn ? reason : "pruned record");
    item.changes = [];
  }
  await save(turns, turn);
}

/** Unsupported mutations cannot discard a required checkpoint's rewind evidence. */
export async function markCodeCheckpointUnavailable(sessionId?: string, reason = "unsupported edits"): Promise<void> {
  const inherited = turnContext.getStore();
  if (requiredCheckpointContext.getStore() === true) {
    if (inherited) blockAutomaticWrites(inherited);
    throw new CodeCheckpointRequiredError();
  }
  const targets = sessionId === undefined ? (inherited ? [inherited] : [])
    : [...inFlight].filter((active) => active.dir === namespace.dir && active.sessionId === sessionId);
  for (const active of targets) if (!active.deleted) downgrade(active, reason);
  await exclusive(async () => {
    if (!targets.some((identity) => !identity.deleted)) return;
    const turns = await load();
    for (const identity of targets) if (!identity.deleted) await makeUnavailable(turns, identity, reason);
  }).catch((error: unknown) => { for (const active of targets) if (!active.deleted) deferUnavailable(active, error); });
}

function releaseTurn(active: ActiveTurn): void {
  active.holders -= 1;
  if (active.holders === 0) inFlight.delete(active);
}

function countChild(children: Map<string, number>, key: string, change: 1 | -1): void {
  const count = (children.get(key) ?? 0) + change;
  if (count === 0) children.delete(key);
  else children.set(key, count);
}

/** Count the executing lifetime, including background and detached work. A child that `recordsInTurn` writes its edits into the turn that
 * started it, also after that turn ended; any other child leaves the turns it overlaps without a restore point. */
export async function trackCodeCheckpointChild(sessionId?: string, recordsInTurn = false): Promise<() => void> {
  const origin = sessionId ?? turnContext.getStore()?.sessionId;
  if (origin === undefined) return () => {};
  const key = childKey(origin);
  const started = turnContext.getStore();
  const turn = recordsInTurn && started?.sessionId === origin ? started : undefined;
  countChild(liveChildren, key, 1);
  if (turn) {
    turn.holders += 1;
    inFlight.add(turn);
  } else {
    countChild(unrecordedChildren, key, 1);
    await markCodeCheckpointUnavailable(origin, "child alive");
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    countChild(liveChildren, key, -1);
    if (turn) releaseTurn(turn);
    else countChild(unrecordedChildren, key, -1);
  };
}

export async function deleteCodeCheckpoints(sessionId: string): Promise<void> {
  await exclusive(async () => {
    for (const active of inFlight) {
      if (active.dir === namespace.dir && active.sessionId === sessionId) active.deleted = true;
    }
    pendingUnavailable.delete(childKey(sessionId));
    const turns = (await load()).filter((turn) => turn.sessionId !== sessionId);
    await save(turns);
    // Damaged ledgers cannot safely identify the owners of their originals.
    for (const name of await readdir(namespace.dir)) {
      if (name.startsWith(`${FILE_NAME}.corrupt-`) && name.endsWith(".bak")) {
        await retryOnFileLock(() => unlink(join(namespace.dir, name)));
      }
    }
    await sweepImages(turns);
  });
}

export type RecordCheckpointEffect = (path: string, options?: { localityFailed?: boolean }) => void;
type MutationRunner<T> = (recordEffect: RecordCheckpointEffect) => Promise<T>;

/** A tracked writer reports a file as soon as its mutation has happened or may have partially happened. */
type FileMutation<T> = (() => Promise<T>) | { run: MutationRunner<T> };

/** Called only after native file-tool authorization and immediately before mutation. */
export async function checkpointFileMutation<T>(
  effects: Array<{ path: string } & ({ content: Buffer | string | null } | { copyFrom: string })>,
  mutation: FileMutation<T>,
  seal?: TargetSeal,
): Promise<T> {
  if (process.platform !== "win32") {
    const run = typeof mutation === "function" ? mutation : () => mutation.run(() => {});
    const sessionId = turnContext.getStore()?.sessionId ?? currentAgentObservationIdentity()?.sessionId;
    if (!sessionId) return observeAgentDocumentMutation(effects, () => checkpointMutation(effects, run, false));
    const originals = await Promise.all(effects.map(async (effect) => {
      try {
        const path = resolvePhysicalFilesystemPath(effect.path, process.cwd(), 64);
        return { path, requestedPath: effect.path, before: await readTerminalReviewText(path) };
      } catch (error) {
        if (!isTerminalReviewUnavailable(error)) throw error;
        log.warn("terminal review baseline unavailable: %s", (error as Error).message);
        return { path: effect.path, requestedPath: effect.path, before: undefined };
      }
    }));
    return observeAgentDocumentMutation(effects, () => checkpointMutation(effects, async () => {
      // Each file's identity is what its writer's own descriptor reported; a write without one records none.
      const { result, owned } = await withOwnedWrites(run);
      if (!(result && typeof result === "object" && "isError" in result && result.isError === true)) {
        for (const original of originals) await terminalFileEvidence.recordWrite(sessionId, original.requestedPath, original.before, owned.get(original.path));
      }
      return result;
    }, false));
  }
  const run: MutationRunner<T> = typeof mutation === "function" ? mutation : mutation.run;
  const tracksEffects = typeof mutation !== "function";
  const sessionId = turnContext.getStore()?.sessionId ?? currentAgentObservationIdentity()?.sessionId;
  if (!sessionId) return observeAgentDocumentMutation(effects, () => checkpointMutation(effects, run, tracksEffects, seal));
  const baselinePaths = withLocalityDecision(() => {
    seal?.verify();
    return effects.map((effect) => {
      try {
        if (seal?.pathFor !== undefined) {
          const admitted = seal.pathFor(effect.path);
          if (admitted === undefined) throw new TargetIdentityChangedError();
          return admitted;
        }
        return resolvePhysicalFilesystemPath(effect.path, process.cwd(), 64);
      }
      catch (error) {
        rethrowLocalityFailure(error);
        if (!isTerminalReviewUnavailable(error)) throw error;
        log.warn("terminal review baseline unavailable: %s", (error as Error).message);
        return undefined;
      }
    });
  });
  const originals = await Promise.all(effects.map(async (effect, index) => {
    const path = baselinePaths[index];
    if (path === undefined) return { path: effect.path, requestedPath: effect.path, before: undefined };
    try {
      return { path, requestedPath: effect.path, before: await readTerminalReviewText(path) };
    } catch (error) {
      rethrowLocalityFailure(error);
      if (!isTerminalReviewUnavailable(error)) throw error;
      log.warn("terminal review baseline unavailable: %s", (error as Error).message);
      return { path: effect.path, requestedPath: effect.path, before: undefined };
    }
  }));
  return observeAgentDocumentMutation(effects, () => checkpointMutation(effects, async (recordEffect) => {
    // Each file's identity is what its writer's own descriptor reported; a write without one records none.
    const { result, owned } = await withOwnedWrites(() => run(recordEffect));
    if (!(result && typeof result === "object" && "isError" in result && result.isError === true)) {
      for (const original of originals) await terminalFileEvidence.recordWrite(sessionId, original.requestedPath, original.before, owned.get(original.path));
    }
    return result;
  }, tracksEffects, seal));
}

async function checkpointMutation<T>(
  effects: Array<{ path: string } & ({ content: Buffer | string | null } | { copyFrom: string })>,
  run: MutationRunner<T>,
  tracksEffects: boolean,
  seal?: TargetSeal,
): Promise<T> {
  const isWindows = process.platform === "win32";
  const runUntracked = () => run(() => {});
  seal?.verify();
  const identity = turnContext.getStore();
  requireAvailableCheckpoint(identity);
  if (!identity || identity.deleted) return runUntracked();
  return exclusive(async () => {
    requireAvailableCheckpoint(identity);
    let turns: Turn[];
    try { turns = await load(); }
    catch (error) { deferUnavailable(identity, error); requireAvailableCheckpoint(identity); return runUntracked(); }
    const turn = turns.find((item) => item.sessionId === identity.sessionId && item.messageId === identity.messageId);
    if (requiredCheckpointContext.getStore() === true && turn?.consumed) throw new CodeCheckpointRequiredError();
    if (!turn || turn.unavailable || identity.unavailable) {
      await makeUnavailable(turns, identity, "unsupported edits");
      requireAvailableCheckpoint(identity);
      return runUntracked();
    }
    if (requiredCheckpointContext.getStore() === true) {
      // Preserve every earlier before-image and refuse new effects if rewind evidence is damaged.
      try { for (const change of turn.changes) await hydrate(change); }
      catch (error) { blockAutomaticWrites(identity, error); }
    }
    const changes: StoredChange[] = [];
    const effectPaths = new Map<string, StoredChange>();
    const targetSeals = new Map<string, TargetSeal>();
    const checkpointEntry = (path: string): string | Promise<string> => {
      if (!isWindows || seal?.entryFor === undefined) return canonicalPath(resolve(path));
      const admitted = seal.entryFor(path);
      if (admitted === undefined) throw new TargetIdentityChangedError();
      return admitted;
    };
    try {
      for (const effect of effects) {
        seal?.verify();
        const path = await checkpointEntry(effect.path);
        const before = await snapshot(path, seal);
        seal?.verify();
        const content = "copyFrom" in effect
          ? (await snapshot(await checkpointEntry(effect.copyFrom), seal)).bytes
          : effect.content;
        seal?.verify();
        const after = typeof content === "string" ? Buffer.from(content) : content;
        if (after && after.length > CODE_CHECKPOINT_POLICY.maxFileBytes) throw new Error("Code checkpoint file limit exceeded");
        let change = changes.find((entry) => entry.path === path);
        if (change) change.afterHash = hash(after);
        else {
          if (seal) {
            const targetSeal = withLocalityDecision(() => {
              seal.verify();
              return sealTargets(() => resolvePhysicalFilesystemPath(path, process.cwd(), 64));
            });
            targetSeals.set(path, targetSeal);
          }
          change = { path, ...await storeImage(before.bytes), mode: before.mode, afterHash: hash(after), from: hash(before.bytes) };
          changes.push(change);
        }
        if (tracksEffects) effectPaths.set(effect.path, change);
      }
    } catch (error) {
      if (isWindows) {
        rethrowLocalityFailure(error);
        if (error instanceof TargetIdentityChangedError) throw error;
      }
      // No effect ran: preserve earlier rewind images and require a person on retry.
      if (requiredCheckpointContext.getStore() === true) blockAutomaticWrites(identity);
      await makeUnavailable(turns, identity, "uncapturable original");
      requireAvailableCheckpoint(identity);
      return runUntracked();
    }
    seal?.verify();
    turn.changes.push(...changes);
    if (requiredCheckpointContext.getStore() === true && ledgerStorageBytes(turns) > CODE_CHECKPOINT_POLICY.maxStorageBytes) {
      turn.changes = turn.changes.filter((entry) => !changes.includes(entry));
      blockAutomaticWrites(identity);
    }
    // Write ahead: a crash cannot leave a successful edit without its before-image.
    try { await save(turns, turn); }
    catch (error) {
      if (requiredCheckpointContext.getStore() === true) {
        identity.automaticWritesBlocked = true;
        turn.changes = turn.changes.filter((entry) => !changes.includes(entry));
        try { await save(turns, turn); }
        catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "Code checkpoint rollback failed", { cause: error });
        }
      }
      throw error;
    }
    if (turn.unavailable) {
      identity.unavailable = true;
      requireAvailableCheckpoint(identity);
      return runUntracked();
    }
    const discardChanges = async (discarded: ReadonlySet<StoredChange>) => {
      const retained = turn.changes.filter((change) => !discarded.has(change));
      if (retained.length === turn.changes.length) return;
      turn.changes = retained;
      await save(turns, turn);
    };
    if (isWindows) {
      try {
        for (const change of changes) {
          const current = await snapshot(change.path, seal).catch((error: unknown) => {
            rethrowLocalityFailure(error);
            if (error instanceof TargetIdentityChangedError) throw error;
            return undefined;
          });
          if (!current || hash(current.bytes) !== change.beforeHash) throw new Error("File changed before checkpointed mutation");
        }
        requireAvailableCheckpoint(identity);
      } catch (error) {
        // The callback has not run, so cleanup needs only the managed ledger.
        await discardChanges(new Set(changes));
        throw error;
      }
    } else {
      for (const change of changes) {
        const current = await snapshot(change.path).catch(() => undefined);
        if (!current || hash(current.bytes) !== change.beforeHash) {
          turn.changes = turn.changes.filter((entry) => !changes.includes(entry));
          await save(turns, turn);
          throw new Error("File changed before checkpointed mutation");
        }
      }
      requireAvailableCheckpoint(identity);
    }
    const snapshotForBookkeeping = (path: string, targetSeal?: TargetSeal) => snapshot(path, targetSeal).catch((error: unknown) => {
      rethrowLocalityFailure(error);
      return undefined;
    });
    const affected = new Set<StoredChange>();
    const runStep = async (recordEffect: RecordCheckpointEffect): Promise<T> => {
      try { return await run(recordEffect); }
      finally { for (const change of changes) finishStep(turn, change); }
    };
    let postEffectSeal = seal;
    let effectLocalityFailed = false;
    const recordEffect: RecordCheckpointEffect = (path, options) => {
      effectLocalityFailed ||= options?.localityFailed === true;
      const change = effectPaths.get(path);
      if (change) {
        affected.add(change);
        postEffectSeal = postEffectSeal?.afterMutation?.(path) ?? postEffectSeal;
      }
    };
    const removeUnchanged = async (inspectTargets: boolean) => {
      const discarded = new Set(tracksEffects ? changes.filter((change) => !affected.has(change)) : []);
      try {
        if (inspectTargets) {
          for (const change of changes) {
            if (discarded.has(change)) continue;
            const current = await snapshotForBookkeeping(change.path, targetSeals.get(change.path));
            if (current && hash(current.bytes) === change.beforeHash) discarded.add(change);
          }
        }
      } finally {
        await discardChanges(discarded);
      }
    };
    const recordVerifiedCounts = async () => {
      for (const change of changes) {
        if (!turn.changes.includes(change)) continue;
        const captures = turn.changes.filter((entry) => entry.path === change.path);
        if (captures.at(-1) !== change
          || captures.some((entry, index) => index > 0 && captures[index - 1].afterHash !== entry.beforeHash)) continue;
        const current = isWindows
          ? await snapshotForBookkeeping(change.path, postEffectSeal)
          : await snapshot(change.path).catch(() => undefined);
        if (!current || hash(current.bytes) !== change.afterHash) continue;
        const first = captures[0];
        const before = (await hydrate(first)).before;
        const original = turnReviewText(before === null ? null : Buffer.from(before, "base64"));
        const after = turnReviewText(current.bytes);
        const counts = countFileChangeLines(original, after);
        if (!counts.exact) continue;
        const previousAdded = change.addedLines;
        const previousRemoved = change.removedLines;
        change.addedLines = counts.added;
        change.removedLines = counts.removed;
        // Optional display metadata cannot evict a fitting restore image.
        if (ledgerStorageBytes(turns) > CODE_CHECKPOINT_POLICY.maxStorageBytes) {
          if (previousAdded === undefined) delete change.addedLines;
          else change.addedLines = previousAdded;
          if (previousRemoved === undefined) delete change.removedLines;
          else change.removedLines = previousRemoved;
          continue;
        }
        finishedSteps.set(stepKey(turn, change), { dir: namespace.dir, addedLines: counts.added, removedLines: counts.removed });
      }
    };
    if (!isWindows) {
      const removeUnchangedPosix = async () => {
        // No-op failures claim no edit; partial effects remain guarded by the intended after-hash.
        for (const change of changes) {
          const current = await snapshot(change.path).catch(() => undefined);
          if (current && hash(current.bytes) === change.beforeHash) {
            const index = turn.changes.indexOf(change);
            if (index >= 0) turn.changes.splice(index, 1);
          }
        }
        await save(turns, turn);
      };
      try {
        const result = await runStep(() => {});
        if (result && typeof result === "object" && "isError" in result && result.isError === true) {
          await removeUnchangedPosix();
        }
        return result;
      } catch (error) {
        await removeUnchangedPosix();
        throw error;
      } finally {
        // Informational totals never replace the effect outcome or weaken restore hashes.
        await recordVerifiedCounts().catch((error: unknown) => log.warn("checkpoint line counts unavailable: %s", (error as Error).message));
      }
    }
    let recordCounts = false;
    try {
      const result = await runStep(recordEffect);
      const failed = Boolean(result && typeof result === "object" && "isError" in result && result.isError === true);
      if (failed || (tracksEffects && affected.size < changes.length)) await removeUnchanged(failed && !effectLocalityFailed);
      recordCounts = !effectLocalityFailed;
      return result;
    } catch (error) {
      const failedLocality = isLocalityFailure(error);
      await removeUnchanged(!failedLocality);
      recordCounts = !failedLocality;
      throw error;
    } finally {
      // Informational totals never replace the effect outcome or weaken restore hashes.
      if (recordCounts) await recordVerifiedCounts().catch((error: unknown) => log.warn("checkpoint line counts unavailable: %s", (error as Error).message));
    }
  });
}

export type CodeRestoreResult = { ok: true } | { ok: false; error: string; conflictingFiles?: string[] };
type RestoreContext = Pick<ToolExecutionContext, "cwd" | "extraAllowedDirectories">;

class TurnReviewReadError extends Error {
  constructor(readonly code: TurnReviewError) { super(code); }
}

function turnReviewText(bytes: Buffer | null): string {
  if (bytes === null) return "";
  const text = bytes.toString("utf8");
  if (text.includes("\0") || !Buffer.from(text).equals(bytes)) throw new TurnReviewReadError("turn-review-unavailable");
  return text;
}

function turnReviewPath(path: string, context: () => RestoreContext): string {
  const { cwd, extraAllowedDirectories } = context();
  const verdict = assertReadableFilePath(path, cwd, buildRuntimeAllowedDirectories(extraAllowedDirectories, cwd));
  const local = relative(cwd, path).split(sep).join("/");
  if (!verdict.ok || verdict.resolved !== path || !local || isAbsolute(local)
    || local.split("/").some((part) => part === ".." || part === ".")
    || /[\u0000-\u001f\u007f\\]/.test(local) || local.length > FILE_MENTION_REFERENCE_POLICY.maxPathChars) {
    throw new TurnReviewReadError("turn-review-unavailable");
  }
  return local;
}

type TurnReviewOptions = { currentDetails?: true; selectedPaths?: readonly string[] };

function turnReviewUnavailable(sessionId: string): boolean {
  return liveChildren.has(childKey(sessionId)) || pendingUnavailable.has(childKey(sessionId))
    || [...inFlight].some((active) => active.dir === namespace.dir && active.sessionId === sessionId);
}

/** The session's latest turn when it can be reviewed; anything else is "unavailable", never a guess. */
function reviewableTurn(turns: Turn[], sessionId: string, turnId: string): Turn {
  if (turnReviewUnavailable(sessionId)) throw new TurnReviewReadError("turn-review-unavailable");
  const turn = turns.filter((item) => item.sessionId === sessionId).at(-1);
  if (!turn || turn.messageId !== turnId || turn.unavailable || turn.consumed) {
    throw new TurnReviewReadError("turn-review-unavailable");
  }
  return turn;
}

function turnReviewIdentity(sessionId: string, turnId: string, local: string): string {
  return JSON.stringify([sessionId, turnId, local]);
}

/** Read the review of `turn` from its captures and the files on disk. Callers hold the exclusive section. */
async function readTurnChangeReview(
  turn: Turn,
  sessionId: string,
  turnId: string,
  context: () => RestoreContext,
  options?: TurnReviewOptions,
): Promise<TurnChangeReview> {
  const workspaceRoot = resolve(context().cwd);
  // Reference sends validate only their selected files; the ordinary review still checks the complete turn.
  const selectedPaths = options?.selectedPaths === undefined ? undefined
    : new Set(options.selectedPaths.map((path) => resolve(workspaceRoot, path)));
  const plan = new Map<string, { first: StoredChange; last: StoredChange; local: string }>();
  for (const change of turn.changes) {
    if (selectedPaths && !selectedPaths.has(change.path)) continue;
    const local = turnReviewPath(change.path, context);
    const previous = plan.get(change.path);
    if (previous && previous.last.afterHash !== change.beforeHash) throw new TurnReviewReadError("turn-review-stale");
    plan.set(change.path, { first: previous?.first ?? change, last: change, local });
  }
  if (selectedPaths && (selectedPaths.size === 0 || [...selectedPaths].some((path) => !plan.has(path)))) {
    throw new TurnReviewReadError("turn-review-unavailable");
  }
  const currentFile = async (path: string, expectedHash: string | null, requireMatch = true) => {
    turnReviewPath(path, context);
    const current = await snapshot(path).catch(() => { throw new TurnReviewReadError("turn-review-stale"); });
    turnReviewPath(path, context);
    if (requireMatch && hash(current.bytes) !== expectedHash) throw new TurnReviewReadError("turn-review-stale");
    return current;
  };
  const kept = new Set(turn.kept ?? []);
  const files: TurnChangeReview["files"] = [];
  const disclosedHashes = new Map<string, string | null>();
  for (const [path, { first, last, local }] of plan) {
    const current = await currentFile(path, last.afterHash, !options?.currentDetails);
    const currentMatches = hash(current.bytes) === last.afterHash;
    disclosedHashes.set(path, hash(current.bytes));
    const before = (await hydrate(first)).before;
    const original = turnReviewText(before === null ? null : Buffer.from(before, "base64"));
    let text: string | undefined;
    try { text = turnReviewText(current.bytes); }
    catch (error) { if (!options?.currentDetails) throw error; }
    if (first.beforeHash === last.afterHash) continue;
    const lineCount = text === undefined ? 0 : countTurnReviewLines(text);
    const hunks = text === undefined ? [] : planTurnReviewHunks(original, text, first.beforeHash === null || current.bytes === null,
      turnReviewIdentity(sessionId, turnId, local)).map((item) => ({ ...item.hunk, kept: kept.has(item.keepKey) }));
    const currentCounts = currentMatches && text !== undefined ? countFileChangeLines(original, text) : undefined;
    const countsKnown = currentCounts?.exact === true || (last.addedLines !== undefined && last.removedLines !== undefined);
    files.push({
      path: local, bytes: current.bytes?.length ?? 0, lineCount,
      added: currentCounts?.exact ? currentCounts.added : last.addedLines ?? 0,
      removed: currentCounts?.exact ? currentCounts.removed : last.removedLines ?? 0,
      operation: first.beforeHash === null ? "create" : last.afterHash === null ? "delete" : "modify",
      countsKnown,
      referenceable: currentMatches && current.bytes !== null && lineCount > 0,
      hunks,
      // A decision rewrites or annotates exactly what is shown, so it needs the turn's own result on disk.
      decidable: currentMatches && text !== undefined,
    });
  }
  // Originals and other files may take asynchronous reads; recheck every final capture before disclosure.
  for (const [path, { last, local }] of plan) {
    if (turnReviewPath(path, context) !== local) throw new TurnReviewReadError("turn-review-stale");
    await currentFile(path, options?.currentDetails ? disclosedHashes.get(path)! : last.afterHash);
  }
  if (turnReviewUnavailable(sessionId)) throw new TurnReviewReadError("turn-review-unavailable");
  if (resolve(context().cwd) !== workspaceRoot) throw new TurnReviewReadError("turn-review-stale");
  return { sessionId, turnId, workspaceRoot, files };
}

/** Build the latest settled turn's review from existing captures without storing review state. */
export async function getTurnChangeReview(
  sessionId: string,
  turnId: string,
  context: () => RestoreContext,
  options?: TurnReviewOptions,
): Promise<TurnReviewResult> {
  return exclusive(async () => {
    try {
      if (turnReviewUnavailable(sessionId)) throw new TurnReviewReadError("turn-review-unavailable");
      const turn = reviewableTurn(await loadLedger(true), sessionId, turnId);
      return { ok: true, review: await readTurnChangeReview(turn, sessionId, turnId, context, options) };
    } catch (error) {
      return { ok: false, error: error instanceof TurnReviewReadError ? error.code : "turn-review-failed" };
    }
  });
}

/** One file a person's own action rewrites: its expected current content and what replaces it (null removes the file). */
interface UserFileWrite {
  path: string;
  expectedHash: string | null;
  next: Buffer | null;
  mode: number;
}

/**
 * Write files on the person's behalf and keep every checkpoint that describes them truthful.
 * All targets are validated and staged before the first one changes. In each session the most recent
 * capture of a written path moves its after-hash to the new content, so the turn's review, its keep/undo
 * controls and a later rewind all still describe the file that is really on disk.
 * `accessDenied` is asked again at every check, the last one immediately before each file is replaced, so it must read
 * the grant and the conversation as they are at that moment, not a copy taken when the action started.
 * Callers hold the exclusive section and pass the loaded ledger. `effects.applied` counts the files actually replaced or
 * removed, as each one is, so a caller still knows after any later failure whether files changed.
 */
async function applyUserFileWrites(
  turns: Turn[],
  writes: readonly UserFileWrite[],
  accessDenied: (path: string) => boolean,
  effects: { applied: number },
): Promise<void> {
  const check = async (write: UserFileWrite) => {
    if (accessDenied(write.path)) throw new TurnReviewReadError("turn-review-write-denied");
    const file = await snapshot(write.path).catch(() => { throw new TurnReviewReadError("turn-review-stale"); });
    if (hash(file.bytes) !== write.expectedHash) throw new TurnReviewReadError("turn-review-stale");
    if (write.next !== null && !await lstat(dirname(write.path)).then((info) => info.isDirectory(), () => false)) {
      throw new TurnReviewReadError("turn-review-stale");
    }
  };
  for (const write of writes) await check(write);
  const staged = new Map(writes.filter((write) => write.next !== null).map((write) => [write.path, stagedPathFor(write.path)] as const));
  try {
    // Write ahead: the ledger names the step and the staged files before either touches the folder. If the app ends in
    // between, the next use of the ledger sees from the file whether the step happened and removes what was staged.
    const moved: Array<{ turn: Turn; change: StoredChange; afterHash: string | null; addedLines?: number; removedLines?: number }> = [];
    for (const write of writes) {
      const nextHash = hash(write.next);
      for (const sessionId of new Set(turns.map((turn) => turn.sessionId))) {
        const last = turns.filter((turn) => turn.sessionId === sessionId && !turn.consumed)
          .flatMap((turn) => turn.changes.map((change) => ({ turn, change }))).filter(({ change }) => change.path === write.path).at(-1);
        if (!last || last.change.afterHash !== write.expectedHash) continue;
        const { change } = last;
        moved.push({ ...last, afterHash: change.afterHash, addedLines: change.addedLines, removedLines: change.removedLines });
        beginStep(change, nextHash);
      }
    }
    // A file that no message changed is not worth a ledger write on every save: its staged copy stays if the app is killed here.
    if (moved.length > 0) await save(turns);
    try {
      for (const write of writes) {
        const temporary = staged.get(write.path);
        if (write.next === null || temporary === undefined) continue;
        const handle = await open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(write.next);
          await handle.chmod(write.mode);
          await handle.sync();
        } finally { await handle.close(); }
      }
      // Recheck after staging, before the first destructive operation.
      for (const write of writes) await check(write);
      for (const write of writes) {
        // Staging took time. The file, the person's grant and the conversation are judged again here, at the
        // effect itself: a file another program saved meanwhile is not overwritten, and a grant withdrawn meanwhile is
        // not used. The effect is attempted once; a failure is reported, never retried against this now-old check.
        // What remains is the instant between this check and the rename: the platform has no compare-and-swap for a
        // whole file, so a write landing in that instant is still replaced.
        await check(write);
        const temporary = staged.get(write.path);
        if (write.next !== null && temporary === undefined) throw new Error("User file write was not staged");
        // Reading the file for that check took time too, so the grant and the conversation are asked once more here,
        // with nothing awaited between the answer and the call that changes the file.
        if (accessDenied(write.path)) throw new TurnReviewReadError("turn-review-write-denied");
        if (temporary !== undefined) {
          await renameFileOnce(temporary, write.path);
          stagedFiles.delete(temporary);
          effects.applied += 1;
        } else if (write.expectedHash !== null) {
          await unlink(write.path);
          effects.applied += 1;
        }
      }
      for (const { turn, change } of moved) finishStep(turn, change);
    } catch (error) {
      // Describe again whatever is on disk now: each capture keeps the hash its file really has.
      for (const entry of moved) {
        delete entry.change.from;
        const current = await snapshot(entry.change.path).catch(() => undefined);
        if (current && hash(current.bytes) === entry.change.afterHash) continue;
        entry.change.afterHash = entry.afterHash;
        if (entry.addedLines !== undefined) entry.change.addedLines = entry.addedLines;
        if (entry.removedLines !== undefined) entry.change.removedLines = entry.removedLines;
      }
      // Files are replaced one at a time. When an earlier one was already replaced, the action was neither done nor
      // refused, and its answer says so instead of reading like a refusal that changed nothing; that holds even when
      // putting the ledger right fails too, which is then reported in the log beside the first failure.
      if (effects.applied === 0) {
        if (moved.length > 0) {
          await save(turns).catch((saveError: unknown) => {
            log.warn("the ledger could not be put right after a refused write: %s", (error as Error).message);
            throw saveError;
          });
        }
        throw error;
      }
      if (!(error instanceof TurnReviewReadError)) log.warn("user file writes stopped part-way: %s", (error as Error).message);
      if (moved.length > 0) {
        await save(turns).catch((saveError: unknown) => {
          log.warn("the ledger could not be put right after a partial write: %s", (saveError as Error).message);
        });
      }
      throw new TurnReviewReadError("turn-review-partial");
    }
  } finally {
    for (const temporary of staged.values()) {
      await unlink(temporary).then(() => { stagedFiles.delete(temporary); }, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") { stagedFiles.delete(temporary); return; }
        // A staged copy that cannot be removed is left in its folder and named in the log. Once a file was replaced
        // the answer must still say so, so this never becomes the outcome then.
        if (effects.applied === 0) throw error;
        log.warn("a staged copy could not be removed: %s (%s)", temporary, error.code ?? error.message);
      });
    }
  }
}

export type UserFileEditError = "changed" | "not-editable" | "denied" | "failed";

/**
 * Read a file the person is about to edit in the app: its bytes and the hash a later save must still find on disk.
 * Only a plain file at its canonical path is editable; a link, a file with other hard links or a special file is not.
 */
export async function readUserEditableFile(path: string): Promise<
  | { ok: true; bytes: Buffer; hash: string; mode: number }
  | { ok: false; error: "not-found" | "not-editable" }
> {
  let file: { bytes: Buffer | null; mode: number };
  try { file = await snapshot(path); }
  catch { return { ok: false, error: "not-editable" }; }
  const digest = hash(file.bytes);
  if (file.bytes === null || digest === null) return { ok: false, error: "not-found" };
  return { ok: true, bytes: file.bytes, hash: digest, mode: file.mode };
}

/**
 * Save text the person typed in the app over a file, if the file still holds what they started from.
 * A file that a turn's checkpoint already covers stays covered: that capture's after-hash follows the save, so the turn's
 * review shows the file as it now is and a rewind of the turn still restores the turn's before-image. A file that no
 * checkpoint covers gets no record; it is the person's own change, as one made in any other editor would be, and a later
 * turn captures the saved content as its before-image.
 */
export async function saveUserFileEdit(
  path: string,
  expectedHash: string,
  next: Buffer,
  accessDenied: (path: string) => boolean,
): Promise<{ ok: true; hash: string } | { ok: false; error: UserFileEditError }> {
  if (next.length > CODE_CHECKPOINT_POLICY.maxFileBytes) return { ok: false, error: "not-editable" };
  return exclusive(async () => {
    const current = await readUserEditableFile(path);
    if (!current.ok) return { ok: false, error: current.error === "not-found" ? "changed" : "not-editable" };
    if (current.hash !== expectedHash) return { ok: false, error: "changed" };
    try {
      await applyUserFileWrites(await load(), [{ path, expectedHash, next, mode: current.mode }], accessDenied, { applied: 0 });
    } catch (error) {
      if (error instanceof TurnReviewReadError) {
        return { ok: false, error: error.code === "turn-review-write-denied" ? "denied" : "changed" };
      }
      log.warn("user file edit failed: %s", (error as Error).message);
      return { ok: false, error: "failed" };
    }
    return { ok: true, hash: hash(next) as string };
  });
}

/**
 * Keep or undo the latest turn's changes for one hunk, one file or the whole turn.
 * Keep records the hunk as reviewed and writes nothing. Undo writes the earlier text back for exactly the
 * chosen change and leaves every other change, and the turn's rewind images, as they were.
 * Returns the review as it is afterwards, so the caller replaces what it shows instead of patching it.
 */
export async function decideTurnChange(
  sessionId: string,
  turnId: string,
  context: () => RestoreContext,
  decision: TurnReviewDecision,
): Promise<TurnReviewResult> {
  return exclusive(async () => {
    const effects = { applied: 0 };
    try {
      const turns = await load();
      const turn = reviewableTurn(turns, sessionId, turnId);
      const workspaceRoot = resolve(context().cwd);
      const wanted = decision.scope === "turn" ? undefined : resolve(workspaceRoot, decision.path);
      const plan = new Map<string, { first: StoredChange; last: StoredChange; local: string }>();
      for (const change of turn.changes) {
        if (wanted !== undefined && change.path !== wanted) continue;
        const local = turnReviewPath(change.path, context);
        const previous = plan.get(change.path);
        if (previous && previous.last.afterHash !== change.beforeHash) throw new TurnReviewReadError("turn-review-stale");
        plan.set(change.path, { first: previous?.first ?? change, last: change, local });
      }
      if (wanted !== undefined && !plan.has(wanted)) throw new TurnReviewReadError("turn-review-stale");
      const keptKeys: string[] = [];
      const writes: UserFileWrite[] = [];
      for (const [path, { first, last, local }] of plan) {
        if (first.beforeHash === last.afterHash) {
          // Nothing of this file is left to decide; naming it for a single decision means the view is out of date.
          if (wanted !== undefined) throw new TurnReviewReadError("turn-review-stale");
          continue;
        }
        const current = await snapshot(path).catch(() => { throw new TurnReviewReadError("turn-review-stale"); });
        if (hash(current.bytes) !== last.afterHash) throw new TurnReviewReadError("turn-review-stale");
        const before = (await hydrate(first)).before;
        const originalBytes = before === null ? null : Buffer.from(before, "base64");
        let hunks: TurnReviewHunkPlan[] | undefined;
        let text = "";
        try {
          text = turnReviewText(current.bytes);
          hunks = planTurnReviewHunks(turnReviewText(originalBytes), text, first.beforeHash === null || current.bytes === null,
            turnReviewIdentity(sessionId, turnId, local));
        } catch (error) {
          // A file that is not text has no hunks; it can still be undone as a whole from its stored image.
          if (!(error instanceof TurnReviewReadError) || decision.scope === "hunk" || decision.action === "keep") throw error;
        }
        const chosen = decision.scope === "hunk" ? hunks?.find((item) => item.hunk.id === decision.hunkId) : undefined;
        if (decision.scope === "hunk" && !chosen) throw new TurnReviewReadError("turn-review-stale");
        if (decision.action === "keep") {
          keptKeys.push(...(chosen ? [chosen] : hunks ?? []).map((item) => item.keepKey));
          continue;
        }
        // A file that the turn created or deleted exists or not as a whole; its single hunk is that decision.
        const wholeFile = !chosen || first.beforeHash === null || current.bytes === null;
        writes.push({
          path,
          expectedHash: last.afterHash,
          next: wholeFile ? originalBytes : Buffer.from(text.slice(0, chosen.newOffset) + chosen.hunk.oldText + text.slice(chosen.newEnd)),
          mode: wholeFile ? first.mode : current.mode,
        });
      }
      if (decision.action === "keep") {
        const kept = [...new Set([...(turn.kept ?? []), ...keptKeys])];
        if (kept.length > MAX_KEPT_HUNKS) throw new Error("Kept hunk limit exceeded");
        turn.kept = kept;
        await save(turns, turn);
      } else if (writes.length > 0) {
        await applyUserFileWrites(turns, writes, (path) => {
          // Read live: a session, folder set or latest turn that changed since the decision makes it stale.
          let access: RestoreContext;
          try { access = context(); }
          catch { throw new TurnReviewReadError("turn-review-stale"); }
          return ensureFileAccess(path, { ...access, metadata: {} }, "write") !== null;
        }, effects);
      }
      return { ok: true, review: await readTurnChangeReview(turn, sessionId, turnId, context, { currentDetails: true }) };
    } catch (error) {
      if (!(error instanceof TurnReviewReadError)) log.warn("turn change decision failed: %s", (error as Error).message);
      if (error instanceof TurnReviewReadError && error.code === "turn-review-partial") return { ok: false, error: error.code };
      // Every file was put back, but what followed (reading the review to answer with) failed: the answer says the undo
      // happened instead of reading like a refusal that changed nothing.
      if (effects.applied > 0) {
        if (error instanceof TurnReviewReadError) log.warn("the review after an undo could not be read: %s", error.code);
        return { ok: false, error: "turn-review-applied" };
      }
      return { ok: false, error: error instanceof TurnReviewReadError ? error.code : "turn-review-failed" };
    }
  });
}

export async function restoreCodeCheckpoint(
  sessionId: string,
  messageId: string,
  context: RestoreContext | (() => RestoreContext),
): Promise<CodeRestoreResult> {
  return exclusive(async () => {
    try {
      const accessDenied = (path: string) => ensureFileAccess(path, {
        ...(typeof context === "function" ? context() : context), metadata: {},
      }, "write");
      if (liveChildren.has(childKey(sessionId))) return { ok: false, error: "code-checkpoint-unavailable" };
      const turns = await load();
      const index = turns.findIndex((turn) => turn.sessionId === sessionId && turn.messageId === messageId);
      if (index < 0 || turns[index].consumed) return { ok: false, error: "code-checkpoint-unavailable" };
      const suffix = turns.slice(index).filter((turn) => turn.sessionId === sessionId);
      if (suffix.some((turn) => turn.unavailable) || [...inFlight].some((active) => active.dir === namespace.dir
        && active.sessionId === sessionId)) return { ok: false, error: "code-checkpoint-unavailable" };
      const plan = new Map<string, { first: StoredChange; last: StoredChange }>();
      const conflicts = new Set<string>();
      for (const change of suffix.flatMap((turn) => turn.changes)) {
        const previous = plan.get(change.path);
        if (previous && previous.last.afterHash !== change.beforeHash) conflicts.add(change.path);
        plan.set(change.path, { first: previous?.first ?? change, last: change });
      }
      const holdsResult = async (path: string, afterHash: string | null): Promise<boolean> => {
        const file = await snapshot(path).catch(() => undefined);
        return file !== undefined && hash(file.bytes) === afterHash;
      };
      const expected = new Map<string, string | null>();
      for (const [path, { first, last }] of plan) {
        if (accessDenied(path)) return { ok: false, error: "code-restore-conflict", conflictingFiles: [path] };
        const parent = first.before === null ? true : await lstat(dirname(path)).then((info) => info.isDirectory(), () => false);
        if (!parent || !await holdsResult(path, last.afterHash)) conflicts.add(path);
        expected.set(path, last.afterHash);
      }
      if (conflicts.size) return { ok: false, error: "code-restore-conflict", conflictingFiles: [...conflicts].sort() };
      const changed = new Map([...plan].filter(([, { first, last }]) => first.beforeHash !== last.afterHash));
      // Read every original before anything is written: one that is damaged stops the undo here.
      const originals = new Map<string, { bytes: Buffer; mode: number; temporary: string }>();
      for (const [path, { first }] of changed) {
        const { before, mode } = await hydrate(first);
        if (before !== null) originals.set(path, { bytes: Buffer.from(before, "base64"), mode, temporary: stagedPathFor(path) });
      }
      const target = turns[index];
      const restored = [...plan.values()].map(({ first }) => ({ ...first, afterHash: first.beforeHash }));
      const undone = new Set<string>();
      const described = new Map([...changed].map(([path, { last }]) => [path, { ...last }] as const));
      try {
        // The undo is a step of each file like any other: one that is cut off is settled file by file and can be run again.
        for (const { first, last } of changed.values()) beginStep(last, first.beforeHash);
        if (changed.size > 0) await save(turns);
        // Stage all replacements before mutation; missing parent directories are external changes and must cause refusal.
        for (const { bytes, mode, temporary } of originals.values()) {
          const handle = await open(temporary, "wx", 0o600);
          try {
            await handle.writeFile(bytes);
            await handle.chmod(mode);
            await handle.sync();
          } finally { await handle.close(); }
        }
        // Recheck all files after staging, before the first destructive operation.
        for (const [path, afterHash] of expected) {
          if (accessDenied(path) || !await holdsResult(path, afterHash)) conflicts.add(path);
        }
        if (conflicts.size) return { ok: false, error: "code-restore-conflict", conflictingFiles: [...conflicts].sort() };
        // A scanner briefly holding a target on Windows must not leave a partial restore.
        for (const path of changed.keys()) {
          const original = originals.get(path);
          if (original === undefined) await retryOnFileLock(() => unlink(path));
          else {
            await renameFile(original.temporary, path);
            stagedFiles.delete(original.temporary);
          }
          undone.add(path);
        }
        // Guard the restored baseline on repeat calls; later points are not forward-restore authority.
        for (const turn of suffix) {
          turn.changes = [];
          turn.consumed = turn !== target;
          // Kept marks described changes that no longer exist.
          delete turn.kept;
        }
        target.changes = restored;
        await save(turns);
        return { ok: true };
      } finally {
        for (const { temporary } of originals.values()) {
          await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
          stagedFiles.delete(temporary);
        }
        if (undone.size < changed.size) {
          // Stopped part-way: the files that were not reached are described as before.
          for (const [path, { last }] of changed) {
            delete last.from;
            if (!undone.has(path)) Object.assign(last, described.get(path));
          }
          await save(turns).catch((error: unknown) => log.warn("a stopped undo was not recorded: %s", (error as Error).message));
        }
      }
    } catch { return { ok: false, error: "code-restore-failed" }; }
  });
}
