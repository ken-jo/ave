import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, fstatSync, futimesSync, linkSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createLogger } from "../../lib/logger.js";
import { filterSensitiveReadPaths } from "../../permissions/sensitive-paths.js";
import { isRecord } from "../../shared/is-record.js";
import type { WorktreeSeedFailure } from "../../shared/worktree-seed-failure.js";
import type { HostGit } from "./host-git.js";
import type { NodeId, OwnedDir } from "./owned-fs.js";
import { isRecordFilePath, type SeedIdentity } from "./workspace-record.js";
import { reachableIn } from "./worktree-seed.js";

const PATHSPEC_FILE = ["--pathspec-from-file=-", "--pathspec-file-nul"];
const DIFF_PATHS = ["--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z"];
type GitOutput = (args: readonly string[], call?: Parameters<HostGit["run"]>[2]) => Promise<string>;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const STANDALONE_INDEX_CONFIG = ["-c", "core.splitIndex=false", "-c", "splitIndex.sharedIndexExpire=never"];

const SEAL_PREFIX = "ave-seal-";
const LOCK_MARKER = "index-lock.json";
const PUBLICATION_INTENT = "publication-intent";
const PREVIOUS_INDEX = "previous-index";
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const log = createLogger("worktree-seal");

interface IndexIdentity {
  id: NodeId;
  size: string;
  mtimeNs: string;
}

interface PublicationIntent {
  runId: string;
  stageId: string;
  attempt: number;
  expectedSeal: string;
  before: IndexIdentity | null;
  beforeDigest?: string;
  published: IndexIdentity;
  backup: IndexIdentity | null;
}

export interface StageIndexPublication {
  runId: string;
  stageId: string;
  attempt: number;
  /** A verified read of the current attempt. A saved seal is flushed before returning its identity. */
  readSeal(): string | null;
}

function indexMetadata(dir: OwnedDir, name = "index"): IndexIdentity | undefined {
  dir.check();
  const stat = lstatSync(join(dir.path, name), { bigint: true, throwIfNoEntry: false });
  dir.check();
  if (stat !== undefined && (!stat.isFile() || stat.nlink !== 1n)) throw new Error("Invalid stage index file");
  return stat === undefined ? undefined : {
    id: `${stat.dev}:${stat.ino}`, size: stat.size.toString(), mtimeNs: stat.mtimeNs.toString(),
  };
}

function sameIndex(left: IndexIdentity | undefined, right: IndexIdentity | undefined): boolean {
  return left?.id === right?.id && left?.size === right?.size && left?.mtimeNs === right?.mtimeNs;
}

function isIndexIdentity(value: unknown): value is IndexIdentity {
  return isRecord(value) && typeof value.id === "string" && /^\d+:[1-9]\d*$/u.test(value.id) &&
    typeof value.size === "string" && /^\d+$/u.test(value.size) &&
    typeof value.mtimeNs === "string" && /^-?\d+$/u.test(value.mtimeNs);
}

function isPublicationIntent(value: unknown, publication: StageIndexPublication): value is PublicationIntent {
  return isRecord(value) && value.runId === publication.runId && value.stageId === publication.stageId &&
    value.attempt === publication.attempt && typeof value.expectedSeal === "string" && SHA256_HEX.test(value.expectedSeal) &&
    isIndexIdentity(value.published) &&
    // Earlier intents can still resolve through the published identity and seal record.
    (value.beforeDigest === undefined || (value.before === null ? value.beforeDigest === "absent" :
      typeof value.beforeDigest === "string" && SHA256_HEX.test(value.beforeDigest))) &&
    (value.before === null ? value.backup === null :
      isIndexIdentity(value.before) && isIndexIdentity(value.backup) && value.before.size === value.backup.size);
}

function readLockReceipt(scratch: OwnedDir): { markerId: NodeId; id: NodeId } | undefined {
  const markerId = scratch.entryId(LOCK_MARKER);
  if (markerId === undefined) return;
  const bytes = scratch.readFile(LOCK_MARKER);
  if (bytes === undefined) throw new Error("The stage index lock marker disappeared");
  const marker = JSON.parse(bytes.toString("utf8"));
  if (typeof marker?.token !== "string" || !/^[a-f0-9-]{36}$/u.test(marker.token) ||
      typeof marker.id !== "string" || scratch.entryId(marker.token) !== marker.id) {
    throw new Error("Invalid stage index lock marker");
  }
  return { markerId, id: marker.id };
}

async function retireSealLock(admin: OwnedDir, scratch: OwnedDir): Promise<void> {
  const receipt = readLockReceipt(scratch);
  if (receipt === undefined) return;
  // The hard link in scratch keeps the inode from being recycled if unrelated Git takes the lock name.
  if (admin.entryId("index.lock") === receipt.id) await admin.remove("index.lock", receipt.id);
  // Unlink the marker first so interrupted cleanup cannot leave it pointing to a missing receipt.
  await scratch.remove(LOCK_MARKER, receipt.markerId);
}

async function restorePublishedIndex(admin: OwnedDir, scratch: OwnedDir, intent: PublicationIntent, verifyPublished: () => void): Promise<void> {
  verifyPublished();
  if (intent.backup === null) {
    if (scratch.entryId(PREVIOUS_INDEX) !== undefined) throw new Error("Unexpected previous stage index");
    verifyPublished();
    unlinkSync(join(admin.path, "index"));
    admin.syncDirectory();
    if (indexMetadata(admin) !== undefined) throw new Error("The published stage index was not removed");
    return;
  }
  const backup = intent.backup;
  const verifyBackup = () => {
    if (!sameIndex(backup, indexMetadata(scratch, PREVIOUS_INDEX))) throw new Error("The previous stage index changed");
  };
  verifyBackup();
  const bytes = scratch.readFile(PREVIOUS_INDEX);
  verifyBackup();
  if (bytes === undefined || String(bytes.length) !== backup.size) throw new Error("The previous stage index could not be read");
  // Keep the backup until the replacement is verified, even if the rename succeeds and a later check fails.
  const restoreName = "restore-index";
  const copy = scratch.createFile(restoreName, { replace: true });
  try {
    writeFileSync(copy.fd, bytes);
    const indexTime = Number(BigInt(backup.mtimeNs) / 1_000_000_000n);
    futimesSync(copy.fd, indexTime, indexTime);
    fsyncSync(copy.fd);
  } finally { closeSync(copy.fd); }
  const restored = indexMetadata(scratch, restoreName);
  if (restored?.id !== copy.id || restored.size !== backup.size) throw new Error("The stage index restore copy changed");
  await admin.replaceFileFrom("index", scratch, restoreName, copy.id, verifyPublished, () => admin.syncFile("index", copy.id));
  if (!sameIndex(restored, indexMetadata(admin))) throw new Error("The restored stage index changed");
}

async function resolvePublication(admin: OwnedDir, scratch: OwnedDir, intent: PublicationIntent, publication: StageIndexPublication): Promise<void> {
  const receipt = readLockReceipt(scratch);
  const verifyLock = () => {
    if (receipt === undefined || admin.entryId("index.lock") !== receipt.id) throw new Error("The stage index lock changed");
  };
  const verifyPublished = () => {
    verifyLock();
    if (!sameIndex(intent.published, indexMetadata(admin))) throw new Error("The published stage index changed");
  };
  verifyLock();
  if (!sameIndex(intent.backup ?? undefined, indexMetadata(scratch, PREVIOUS_INDEX))) {
    throw new Error("The previous stage index changed");
  }
  const live = indexMetadata(admin);
  if (!sameIndex(intent.published, live)) {
    // The original can survive publication or be restored at a different inode.
    const digest = live === undefined ? "absent" : admin.hashFile("index")?.sha256;
    if (intent.beforeDigest === undefined || digest !== intent.beforeDigest ||
        publication.readSeal() !== null) throw new Error("The live stage index does not match the publication intent");
    if (live === undefined) admin.syncDirectory();
    else admin.syncFile("index", live.id);
    verifyLock();
    if (!sameIndex(live, indexMetadata(admin))) throw new Error("The original stage index changed during recovery");
    return;
  }
  const record = publication.readSeal();
  if (record === null) await restorePublishedIndex(admin, scratch, intent, verifyPublished);
  else if (record !== intent.expectedSeal) throw new Error("The stage seal record changed");
  else verifyPublished();
}

function warnPublicationRetained(scratch: OwnedDir): void {
  log.warn("Stage index publication unresolved. Scratch retained at %s", basename(scratch.path));
}

async function retirePublication(scratch: OwnedDir, intentId: NodeId): Promise<void> {
  // Once resolution is known, an interruption leaves ordinary scratch for receipt-based cleanup.
  await scratch.remove(PUBLICATION_INTENT, intentId);
  scratch.syncDirectory();
  const backupId = scratch.entryId(PREVIOUS_INDEX);
  if (backupId !== undefined) await scratch.remove(PREVIOUS_INDEX, backupId);
}

export async function recoverPrivateStageIndexes(admin: OwnedDir, publication: StageIndexPublication): Promise<boolean> {
  for (const name of admin.list()) {
    if (!name.startsWith(SEAL_PREFIX)) continue;
    const scratch = admin.existing(name);
    if (scratch === undefined) continue;
    try {
      const intentId = scratch.entryId(PUBLICATION_INTENT);
      if (intentId !== undefined) {
        const bytes = scratch.readFile(PUBLICATION_INTENT);
        if (bytes === undefined || scratch.entryId(PUBLICATION_INTENT) !== intentId) throw new Error("The stage publication intent changed");
        const intent: unknown = JSON.parse(bytes.toString("utf8"));
        if (!isPublicationIntent(intent, publication)) throw new Error("Invalid stage publication intent");
        await resolvePublication(admin, scratch, intent, publication);
        await retirePublication(scratch, intentId);
      }
    } catch {
      warnPublicationRetained(scratch);
      return false;
    }
    await retireSealLock(admin, scratch);
    await admin.remove(name, scratch.id);
  }
  return true;
}

/** Stage and commit with a private index, then publish it and record the seal under the live lock. */
export async function withPrivateStageIndex<Staged, Result>(
  admin: OwnedDir, shared: OwnedDir, git: GitOutput,
  stage: (git: GitOutput, scratch: OwnedDir) => Promise<Staged>,
  finish: (git: GitOutput, staged: Staged, publishIndex: (recordSeal: (beforeReplace: () => void) => Promise<void>, expectedSeal: string) => Promise<void>) => Promise<Result>,
  publication: StageIndexPublication,
): Promise<Result> {
  // The index replacement and the exclusive lock link need to be on the registration's volume.
  const scratch = admin.makeTemp(SEAL_PREFIX);
  let preserveScratch = false;
  let intentId: NodeId | undefined;
  try {
    const objects = scratch.make("objects");
    const before = indexMetadata(admin);
    const initial = admin.readFile("index");
    if (!sameIndex(before, indexMetadata(admin)) || (before === undefined) !== (initial === undefined) ||
        (initial !== undefined && before?.size !== String(initial.length))) throw new Error("The stage index changed while copying it");
    const initialHash = initial === undefined ? undefined : createHash("sha256").update(initial).digest("hex");
    // Round down so Git does not trust a cached stat entry that was ambiguous in the original index.
    const indexTime = before === undefined ? undefined : Number(BigInt(before.mtimeNs) / 1_000_000_000n);
    const copyInitialIndex = (name: string) => {
      if (indexTime === undefined || initial === undefined) return undefined;
      const copy = scratch.createFile(name);
      try {
        writeFileSync(copy.fd, initial);
        futimesSync(copy.fd, indexTime, indexTime);
        if (name === PREVIOUS_INDEX) fsyncSync(copy.fd);
      } finally { closeSync(copy.fd); }
      return copy.id;
    };
    copyInitialIndex("index");
    const staging = { index: join(scratch.path, "index"), alternate: shared.path };
    const check = () => {
      scratch.check();
      objects.check();
      shared.check();
    };
    const privateGit: GitOutput = (args, call) => {
      check();
      return git(args, { ...call, staging, objectDirectory: objects.path,
        drivers: [...call?.drivers ?? [], ...STANDALONE_INDEX_CONFIG, "-c", "pack.packSizeLimit=0"],
        canLaunch: () => { check(); return true; } });
    };
    // Every split index has a link extension. A byte match can also occur in a standalone index.
    if (indexTime !== undefined && initial?.includes("link")) {
      // Reading a split index refreshes its backing file before applying the split-index configuration.
      // Convert the copy with the scratch directory as its admin directory so that refresh stays there.
      for (const name of admin.list()) {
        if (!name.startsWith("sharedindex.")) continue;
        const oid = name.slice("sharedindex.".length);
        // A split index's link extension holds the base object ID in binary.
        if (!OBJECT_ID.test(oid) || !initial.includes(Buffer.from(oid, "hex"))) continue;
        const bytes = admin.readFile(name);
        if (bytes === undefined) throw new Error("The stage shared index disappeared while copying it");
        const copy = scratch.createFile(name);
        try { writeFileSync(copy.fd, bytes); } finally { closeSync(copy.fd); }
      }
      const format = (await git(["rev-parse", "--show-object-format"])).trim();
      if (format !== "sha1" && format !== "sha256") throw new Error("The stage object format could not be verified");
      scratch.make("refs");
      await scratch.writeFileAtomic("HEAD", "ref: refs/heads/unused\n");
      // The conversion may inspect racily clean entries. Only the object format comes from repository configuration.
      if (format === "sha256") await scratch.writeFileAtomic("config", "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n");
      await git(["update-index", "--no-split-index"], {
        repository: { gitDir: scratch.path, commonDir: scratch.path, objectDirectory: objects.path },
        drivers: STANDALONE_INDEX_CONFIG,
        canLaunch: () => { check(); return true; },
      });
      const index = openSync(staging.index, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = fstatSync(index, { bigint: true });
        if (scratch.entryId("index", "single-link-file") !== `${stat.dev}:${stat.ino}` || stat.nlink !== 1n) {
          throw new Error("The private stage index changed during conversion");
        }
        futimesSync(index, indexTime, indexTime);
      } finally { closeSync(index); }
    }
    const staged = await stage(privateGit, scratch);

    // A plain add writes loose objects. Pack exactly that private store's objects, with no walk through the shared history.
    const ids = objects.list().flatMap(prefix => {
      if (prefix === "info" || prefix === "pack") return [];
      if (!/^[a-f0-9]{2}$/u.test(prefix)) throw new Error("Unexpected entry in the stage object store");
      const fanout = objects.existing(prefix);
      if (fanout === undefined) throw new Error("The stage object directory changed");
      return fanout.list().map(suffix => {
        const id = prefix + suffix;
        if (!OBJECT_ID.test(id)) throw new Error("Invalid stage object name");
        return id;
      });
    });
    let packName: string | undefined;
    if (ids.length > 0) {
      const hash = (await privateGit(["pack-objects", "--quiet", join(scratch.path, "seal")], { stdin: `${ids.join("\n")}\n` })).trim();
      if (!OBJECT_ID.test(hash)) throw new Error("Git did not write the stage object pack");
      packName = `seal-${hash}.pack`;
    }

    // Record the inode and token first. The exclusive link leaves recovery evidence even if we stop as soon as the lock appears.
    const token = randomUUID();
    const receipt = scratch.createFile(token);
    closeSync(receipt.fd);
    await scratch.writeFileAtomic(LOCK_MARKER, JSON.stringify({ id: receipt.id, token }));
    check();
    if (scratch.entryId(token, "single-link-file") !== receipt.id) throw new Error("The stage index lock receipt changed");
    linkSync(join(scratch.path, token), join(admin.path, "index.lock"));

    const checkLock = () => {
      check();
      if (admin.entryId("index.lock") !== receipt.id) throw new Error("The stage index lock changed");
    };
    const verifyIndex = () => {
      checkLock();
      if (!sameIndex(before, indexMetadata(admin)) || admin.hashFile("index")?.sha256 !== initialHash ||
          !sameIndex(before, indexMetadata(admin))) throw new Error("The stage index changed before publication");
    };
    verifyIndex();
    if (packName !== undefined) {
      // A crash after pack installation and before the index rename leaves only validated unreachable objects.
      const pack = openSync(join(scratch.path, packName), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        await git(["index-pack", "--stdin"], { stdinFd: pack, objectDirectory: shared.path, canLaunch: () => { checkLock(); return true; } });
      } finally { closeSync(pack); }
    }
    verifyIndex();
    const commitGit: GitOutput = (args, call) => {
      checkLock();
      return git(args, { ...call, staging, objectDirectory: shared.path,
        drivers: [...call?.drivers ?? [], ...STANDALONE_INDEX_CONFIG],
        canLaunch: () => { checkLock(); return true; } });
    };
    return await finish(commitGit, staged, async (recordSeal, expectedSeal) => {
      const published = indexMetadata(scratch);
      if (published === undefined) {
        // An empty worktree can have no index, even after a successful add.
        verifyIndex();
        if (initial !== undefined) throw new Error("The private stage index disappeared");
        await recordSeal(verifyIndex);
        return;
      }
      const backupId = copyInitialIndex(PREVIOUS_INDEX);
      const backup = indexMetadata(scratch, PREVIOUS_INDEX);
      if (backup?.id !== backupId) throw new Error("The previous stage index changed while copying it");
      const { runId, stageId, attempt } = publication;
      const intent: PublicationIntent = {
        runId, stageId, attempt, expectedSeal, before: before ?? null, beforeDigest: initialHash ?? "absent",
        published, backup: backup ?? null,
      };
      await scratch.writeFileAtomic(PUBLICATION_INTENT, JSON.stringify(intent), { durable: true });
      admin.syncDirectory();
      preserveScratch = true;
      try {
        intentId = scratch.entryId(PUBLICATION_INTENT, "single-link-file");
        if (intentId === undefined) throw new Error("The stage publication intent disappeared");
        await admin.replaceFileFrom("index", scratch, "index", published.id, () => {
          verifyIndex();
          if (!sameIndex(published, indexMetadata(scratch))) throw new Error("The private stage index changed");
        }, () => admin.syncFile("index", published.id));
        try {
          await recordSeal(() => {
            checkLock();
            if (!sameIndex(published, indexMetadata(admin))) throw new Error("The published stage index changed");
          });
        } catch (error) {
          await resolvePublication(admin, scratch, intent, publication);
          preserveScratch = false;
          throw error;
        }
        preserveScratch = false;
      } catch (error) {
        if (preserveScratch) warnPublicationRetained(scratch);
        throw error;
      }
    });
  } finally {
    try {
      if (!preserveScratch && admin.entryId(basename(scratch.path)) === scratch.id) {
        if (intentId !== undefined) await retirePublication(scratch, intentId);
        await retireSealLock(admin, scratch);
        await admin.remove(basename(scratch.path), scratch.id);
      }
    } catch {
      // Recovery can retire the remaining scratch entries without changing the result of this attempt.
      log.warn("Stage index scratch cleanup failed");
    }
  }
}

function gitPaths(output: string): string[] {
  if (output === "") return [];
  if (!output.endsWith("\0")) throw new Error("Incomplete Git path list");
  return output.slice(0, -1).split("\0");
}

export { filterSensitiveReadPaths as sensitiveStagePaths };

/** Identities along a path, without traversing symlinks or junctions. The walk stops at the first entry that is not a directory. */
function pathIds(stage: OwnedDir, path: string): NodeId[] {
  const parts = path.split("/");
  if (parts.some(part => part === "" || part === "." || part === "..") ||
      (process.platform === "win32" && !isRecordFilePath(path))) throw new Error("Invalid Git status path");
  const ids: NodeId[] = [];
  let current = stage.path;
  for (const part of parts) {
    current = join(current, part);
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) break;
    ids.push(`${stat.dev}:${stat.ino}`);
    if (!stat.isDirectory()) break;
  }
  return ids;
}

/**
 * Stage the changes of a passed stage that was seeded, with `git add -A` as for any stage. Seeds are chosen only where the stage's own committed rules ignore them, so the
 * add passes them over by itself. Two things can still put seeded entries in its way, and each is held out by an exclude pathspec:
 * - the stage changed a `.gitignore` file, so a recorded spelling is no longer ignored (`ignoredInRun` asks the stage's rules again);
 * - Git lists a seed under another name: a rename, a hard link, a link entry a directory-only rule does not match, or a case or
 *   Unicode spelling the file system resolves to a recorded location although Git's name rules keep them apart. Only the file
 *   system can tell these, so each listed path is compared with the seeds' identities and with what now stands at each recorded spelling.
 * Every exclude is a recorded spelling or a prefix of a path Git listed, with directories and no links above it, so Git matches it as given.
 */
export async function stageWorktreeChanges(stage: OwnedDir, entries: readonly SeedIdentity[], git: GitOutput,
  ignoredInRun: (paths: readonly string[]) => Promise<ReadonlySet<string>>): Promise<WorktreeSeedFailure[]> {
  const reachable = entries.map(seed => seed.path).filter(path => reachableIn(stage, path));
  const stillIgnored = await ignoredInRun(reachable);
  const excluded = new Set(reachable.filter(path => !stillIgnored.has(path)));

  const seeds = new Map(entries.map(seed => [seed.id, seed.kind]));
  // What now stands at a recorded spelling and is not the seed itself: a replacement, or output written there.
  function seedLocations(): Set<NodeId> {
    const locations = new Set<NodeId>();
    for (const seed of entries) {
      const ids = pathIds(stage, seed.path);
      const leaf = ids.length === seed.path.split("/").length ? ids.at(-1) : undefined;
      if (leaf !== undefined && !seeds.has(leaf)) locations.add(leaf);
    }
    return locations;
  }
  function heldPrefix(path: string, ids: readonly NodeId[], locations: ReadonlySet<NodeId>): { path: string; replacement: boolean } | undefined {
    const parts = path.split("/");
    const at = ids.findIndex((id, index) => locations.has(id) || seeds.get(id) === "link" || (index === parts.length - 1 && seeds.has(id)));
    return at === -1 ? undefined : { path: parts.slice(0, at + 1).join("/"), replacement: locations.has(ids[at]) };
  }
  const locations = seedLocations();
  const candidates = gitPaths(await git(["ls-files", "--others", "--modified", "--deleted", "--exclude-standard", "--deduplicate", "-z"], { exact: true }));
  const staged = new Set(gitPaths(await git(["diff", "--cached", "--ita-visible-in-index", ...DIFF_PATHS, "HEAD"], { exact: true })));
  stage.check();
  const failures: WorktreeSeedFailure[] = [];
  for (const listed of new Set([...candidates, ...staged])) {
    // Git lists an untracked nested repository as a folder, with a trailing slash.
    const path = listed.replace(/\/$/u, "");
    const held = heldPrefix(path, pathIds(stage, path), locations);
    if (held === undefined) continue;
    excluded.add(held.path);
    if (held.replacement && !failures.some(failure => failure.path === held.path)) {
      failures.push({ kind: "output", code: "seed-location-output-omitted", path: held.path });
    }
  }

  const isExcluded = (path: string): boolean => {
    for (let index = path.indexOf("/"); index !== -1; index = path.indexOf("/", index + 1)) {
      if (excluded.has(path.slice(0, index))) return true;
    }
    return excluded.has(path);
  };
  const reset = [...staged].filter(isExcluded);
  if (reset.length) await git(["reset", "-q", "HEAD", ...PATHSPEC_FILE], { stdin: reset.map(path => `:(literal)${path}\0`).join("") });
  if (excluded.size === 0) await git(["add", "-A"]);
  else await git(["add", "-A", ...PATHSPEC_FILE], { stdin: `.\0${[...excluded].map(path => `:(exclude,literal)${path}\0`).join("")}` });
  const published = gitPaths(await git(["diff", "--cached", ...DIFF_PATHS, "HEAD"], { exact: true }));
  const present = new Set(gitPaths(await git(["diff", "--cached", "--diff-filter=AMT", ...DIFF_PATHS, "HEAD"], { exact: true })));
  // Additions relative to HEAD can already be tracked in the original index.
  const additions = gitPaths(await git(["diff", "--cached", "--diff-filter=A", ...DIFF_PATHS, "HEAD"], { exact: true }));
  const ignored = await ignoredInRun(additions.filter(path => !staged.has(path) && reachableIn(stage, path)));
  stage.check();
  for (const location of seedLocations()) locations.add(location);
  for (const path of published) {
    const ids = pathIds(stage, path);
    if (present.has(path) && ids.length !== path.split("/").length) throw new Error("A staged file disappeared");
    if (isExcluded(path) || ignored.has(path) || heldPrefix(path, ids, locations) !== undefined) {
      throw new Error("A held-out seed path was staged");
    }
  }
  return failures;
}
