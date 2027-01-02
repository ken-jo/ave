import { createHash, hash } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { bindAveHomeFiles, openReadOnlyFile, withAveHomeAuthorityLock } from "../shared/ave-home-authority.js";
import { runAveHomeAuthorityEffect } from "../shared/ave-home.js";
import { ensureSessionDirectory } from "./session-directory.js";
import { assertHostArchiveWriter } from "../shared/ave-home-configuration-access.js";
import type { ScheduleRunRecord } from "../shared/routines-types.js";
import { regularTranscript } from "./large-session-resume.js";
import { finishArchiveLink, readLink, stageArchiveLink } from "./session-archive-recovery.js";
import { type ArchivedHistory, historyRevision } from "./session-history-page.js";
import { checkVersion } from "./session-jsonl.js";

// The live name always resolves to a complete transcript. While both names
// exist the only allowed write is an atomic replacement under the same lock.
function identity(file: BigIntStats) {
  return [file.dev, file.ino, file.size, file.mtimeNs].join(":");
}

function proof(file: BigIntStats, digest: string) {
  return hash("sha256", `${identity(file)}:${digest}`);
}

function inspect(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function checkPair(path: string, snapshot: string, original: BigIntStats) {
  const live = inspect(path);
  const copy = inspect(snapshot);
  if (!live?.isFile() || !copy?.isFile() || live.nlink !== 2n || copy.nlink !== 2n ||
    identity(live) !== identity(original) || !live.ino) throw new Error("Large session changed during archival");
  checkVersion(live, copy);
  return live;
}

function locations(home: string, root: string, id: string) {
  const folder = join(root, id);
  return {
    folder, disk: bindAveHomeFiles(folder, home),
    intent: join(root, `${id}.transfer`),
    pending: join(folder, "history-pending.json"),
  };
}

type Marker = NonNullable<ReturnType<typeof readLink>>;
type Retire = () => Promise<void>;
export type CheckpointRetirement = {
  (kind: "transfer" | "pending" | "snapshot", number: number, marker?: Marker): Retire;
  publishMarker?: (path: string, marker: Marker) => Promise<void>;
  transfer?: (kind: "link" | "rollback" | "copy", number: number, version: BigIntStats,
    marker?: Marker, validate?: () => void) => Promise<boolean>;
};

type Cleanup = {
  prepare?: CheckpointRetirement;
  onPending?: (retire: Retire) => void;
};

type ArchiveInput = Cleanup & {
  home: string; root: string; id: string; path: string; version: BigIntStats; digest: string;
  number: number | undefined; end: number | undefined; first: unknown; schedules: ScheduleRunRecord[];
  validate: (linked?: BigIntStats) => void;
  publish: (archiveNumber?: number) => Promise<void>;
  onRollback?: (version: BigIntStats) => void;
  warn?: (error: unknown, retry?: Retire) => void;
};

export async function archiveAndPublish(input: ArchiveInput) {
  const { home, root, id, path, version, digest, number, end, first, schedules, validate, publish } = input;
  if (number === undefined || !Number.isSafeInteger(number) || number < 1) throw new Error("Invalid checkpoint number");
  if (!input.prepare?.transfer) assertHostArchiveWriter();
  const { folder, disk, intent, pending } = locations(home, root, id);
  for (const dir of [root, folder]) {
    if (process.platform === "win32") {
      runAveHomeAuthorityEffect(home, folder, () => ensureSessionDirectory(dir, { recursive: true, mode: 0o700 }));
    } else {
      await disk.mkdir(dir, { recursive: true, mode: 0o700 });
    }
    if (!lstatSync(dir).isDirectory()) throw new Error("Invalid checkpoint directory");
  }
  if (inspect(intent)) throw new Error("Interrupted archive requires recovery");
  const snapshot = join(folder, `${number}.jsonl`);
  const transfer = input.prepare?.transfer;
  const source = historyRevision(id, version);
  if (end && version.ino && version.dev === lstatSync(folder, { bigint: true }).dev) {
    // ctime changes twice. Until separation, bind the intent to the original
    // inode and byte digest instead of guessing its final ctime.
    const link = await stageArchiveLink(intent, number, { source, copy: proof(version, digest), end }, first, schedules, input.prepare?.publishMarker);
    const retire = input.prepare?.("transfer", number, link) ?? (() => disk.unlink(intent));
    let linked = false;
    try {
      validate();
      if (transfer) linked = await transfer("link", number, version, link, validate);
      else try {
        await disk.link(path, snapshot);
        linked = true;
      } catch (error) {
        if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      if (linked) {
        const pair = checkPair(path, snapshot, version);
        if (!transfer) await disk.syncExistingFile(snapshot);
        checkVersion(pair, checkPair(path, snapshot, version));
        validate(pair);
        await publish(number);
        const saved = regularTranscript(snapshot);
        if (identity(saved) !== identity(version)) throw new Error("Archived transcript changed");
        const archive = { source, copy: historyRevision(id, saved), end };
        // Publication has committed. Metadata and cleanup failures cannot
        // make the caller retry the summary against an already replaced file.
        try {
          const marker = await stageArchiveLink(pending, number, archive, first, schedules, input.prepare?.publishMarker);
          input.onPending?.(input.prepare?.("pending", number, marker) ?? (() => disk.unlink(pending)));
        } catch (error) {
          input.warn?.(error, retire);
          return archive;
        }
        // A refused or unconfirmed grant must not be replayed after metadata
        // publication. Recovery will examine any remaining intent under lock.
        try { await retire(); } catch (error) { input.warn?.(error); }
        return archive;
      }
    } catch (error) {
      // Errors after the rename include journal or directory sync failures.
      // A detached checkpoint is the only original. Never unlink it.
      if (linked) {
        if (inspect(path)?.nlink !== 2n) {
          const committed = await recoverUnderLock(home, root, id, input, retire);
          if (!committed) throw error;
          input.warn?.(error);
          return committed;
        }
        const pair = checkPair(path, snapshot, version);
        if (transfer) await transfer("rollback", number, pair, link);
        else await disk.unlinkDurable(snapshot);
        const restored = regularTranscript(path);
        await verifyOriginal(path, restored, proof(version, digest));
        input.onRollback?.(restored);
      } else if (transfer && ((error as NodeJS.ErrnoException)?.code === "AVE_RENAME_UNCONFIRMED" || inspect(snapshot))) {
        // Retain the authenticated intent if the native effect may have committed.
        throw error;
      }
      await retire();
      throw error;
    }
    await retire();
  }

  // Cross-device, unsupported hard links or no pageable boundary.
  validate();
  if (transfer) await transfer("copy", number, version, undefined, validate);
  else {
    await disk.copyFile(path, snapshot, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await disk.syncExistingFile(snapshot);
  }
  const copy = regularTranscript(snapshot);
  if (copy.size !== version.size) throw new Error("Incomplete large session checkpoint");
  const archive = end ? { source, copy: historyRevision(id, copy), end } : undefined;
  if (archive) {
    const marker = await stageArchiveLink(pending, number, archive, first, schedules, input.prepare?.publishMarker);
    input.onPending?.(input.prepare?.("pending", number, marker) ?? (() => disk.unlink(pending)));
  }
  validate();
  await publish();
  return archive;
}

// Only interrupted transfers need a second digest. Hold the same transcript
// lock as normal publication. Never derive destinations from journal contents.
export function recoverArchiveTransfer(home: string, root: string, id: string, prepare?: CheckpointRetirement) {
  // A killed writer leaves the standard ten-second lease. Allow it to expire.
  return withAveHomeAuthorityLock(join(dirname(root), `${id}.jsonl`),
    () => recoverUnderLock(home, root, id, { prepare }), { createTarget: false, retries: 25 });
}

async function recoverUnderLock(home: string, root: string, id: string, cleanup: Cleanup, prepared?: Retire) {
  const { folder, disk, intent, pending } = locations(home, root, id);
  if (!lstatSync(root).isDirectory() || !lstatSync(folder).isDirectory()) throw new Error("Invalid checkpoint directory");
  if (!cleanup.prepare?.transfer) assertHostArchiveWriter();
  const link = readLink(intent);
  if (!link) throw new Error("Invalid archive transfer");
  const retire = prepared ?? cleanup.prepare?.("transfer", link.compactNum, link) ?? (() => disk.unlink(intent));
  const path = join(dirname(root), `${id}.jsonl`);
  const snapshot = join(folder, `${link.compactNum}.jsonl`);
  const live = lstatSync(path, { bigint: true });
  const file = inspect(snapshot);
  if (!file && historyRevision(id, regularTranscript(path)) === link.archive.source) {
    await retire();
    return;
  }
  // A crash can also land between unlinking a rolled-back snapshot and
  // clearing the intent. Revalidate the original with its new ctime.
  const candidate = file ?? live;
  if (!candidate.isFile() || !live.isFile() || candidate.size <= link.archive.end
    || live.nlink !== candidate.nlink || (live.nlink !== 1n && live.nlink !== 2n)) throw new Error("Invalid archive files");
  const target = file ? snapshot : path;
  await verifyOriginal(target, candidate, link.archive.copy);
  checkVersion(live, lstatSync(path, { bigint: true }));
  let committed: ArchivedHistory | undefined;
  if (!file) {
    regularTranscript(path);
  } else if (live.nlink === 2n) {
    const pair = checkPair(path, snapshot, file);
    if (cleanup.prepare?.transfer) await cleanup.prepare.transfer("rollback", link.compactNum, pair, link);
    else await disk.unlinkDurable(snapshot);
  } else {
    regularTranscript(path);
    const copy = historyRevision(id, regularTranscript(snapshot));
    await disk.syncExistingFile(path);
    const marker = await finishArchiveLink(pending, path, link, copy, cleanup.prepare?.publishMarker);
    cleanup.onPending?.(cleanup.prepare?.("pending", link.compactNum, marker) ?? (() => disk.unlink(pending)));
    committed = marker.archive;
  }
  await retire();
  return committed;
}

async function verifyOriginal(target: string, candidate: BigIntStats, expected: string) {
  const digest = createHash("sha256");
  const handle = await openReadOnlyFile(target);
  try {
    checkVersion(candidate, await handle.stat({ bigint: true }));
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) digest.update(chunk);
  } finally {
    await handle.close();
  }
  checkVersion(candidate, lstatSync(target, { bigint: true }));
  if (proof(candidate, digest.digest("hex")) !== expected) throw new Error("Archive integrity check failed");
}
