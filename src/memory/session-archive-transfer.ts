import { createHash, hash } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { syncExistingFile } from "../lib/atomic-file.js";
import { bindAveHomeFiles, openReadOnlyFile } from "../shared/ave-home-authority.js";
import type { ScheduleRunRecord } from "../shared/routines-types.js";
import { regularTranscript } from "./large-session-resume.js";
import { finishArchiveLink, readLink, stageArchiveLink } from "./session-archive-recovery.js";
import { historyRevision } from "./session-history-page.js";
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

type ArchiveInput = {
  home: string; root: string; id: string; path: string; version: BigIntStats; digest: string;
  number: number | undefined; end: number | undefined; first: unknown; schedules: ScheduleRunRecord[];
  validate: (linked?: BigIntStats) => void;
  publish: () => Promise<void>;
};

export async function archiveAndPublish(input: ArchiveInput) {
  const { home, root, id, path, version, digest, number, end, first, schedules, validate, publish } = input;
  if (number === undefined || !Number.isSafeInteger(number) || number < 1) throw new Error("Invalid checkpoint number");
  const { folder, disk, intent, pending } = locations(home, root, id);
  for (const dir of [root, folder]) {
    await disk.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error("Invalid checkpoint directory");
  }
  if (inspect(intent)) throw new Error("Interrupted archive requires recovery");
  const snapshot = join(folder, `${number}.jsonl`);
  const source = historyRevision(id, version);
  if (end && version.ino && version.dev === lstatSync(folder, { bigint: true }).dev) {
    // ctime changes twice. Until separation, bind the intent to the original
    // inode and byte digest instead of guessing its final ctime.
    await stageArchiveLink(intent, number, { source, copy: proof(version, digest), end }, first, schedules);
    let linked = false;
    try {
      validate();
      try {
        await disk.link(path, snapshot);
        linked = true;
      } catch (error) {
        if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      if (linked) {
        const pair = checkPair(path, snapshot, version);
        await syncExistingFile(snapshot);
        checkVersion(pair, checkPair(path, snapshot, version));
        validate(pair);
        await publish();
        const saved = regularTranscript(snapshot);
        if (identity(saved) !== identity(version)) throw new Error("Archived transcript changed");
        const archive = { source, copy: historyRevision(id, saved), end };
        await stageArchiveLink(pending, number, archive, first, schedules);
        await disk.unlink(intent);
        return archive;
      }
    } catch (error) {
      // Errors after the rename include journal or directory sync failures.
      // A detached checkpoint is the only original. Never unlink it.
      if (linked) {
        if (inspect(path)?.nlink !== 2n) throw error;
        checkPair(path, snapshot, version);
        await disk.unlink(snapshot);
      }
      await disk.unlink(intent);
      throw error;
    }
    await disk.unlink(intent);
  }

  // Cross-device, unsupported hard links or no pageable boundary.
  validate();
  await disk.copyFile(path, snapshot, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  await syncExistingFile(snapshot);
  const copy = regularTranscript(snapshot);
  if (copy.size !== version.size) throw new Error("Incomplete large session checkpoint");
  const archive = end ? { source, copy: historyRevision(id, copy), end } : undefined;
  if (archive) await stageArchiveLink(pending, number, archive, first, schedules);
  validate();
  await publish();
  return archive;
}

// Only interrupted transfers need a second digest. Hold the same transcript
// lock as normal publication. Never derive destinations from journal contents.
export async function recoverArchiveTransfer(home: string, root: string, id: string) {
  const { folder, disk, intent, pending } = locations(home, root, id);
  if (!lstatSync(root).isDirectory() || !lstatSync(folder).isDirectory()) throw new Error("Invalid checkpoint directory");
  const link = readLink(intent);
  if (!link) throw new Error("Invalid archive transfer");
  const path = join(dirname(root), `${id}.jsonl`);
  const snapshot = join(folder, `${link.compactNum}.jsonl`);
  const live = lstatSync(path, { bigint: true });
  const file = inspect(snapshot);
  if (!file && historyRevision(id, regularTranscript(path)) === link.archive.source) {
    await disk.unlink(intent);
    return;
  }
  // A crash can also land between unlinking a rolled-back snapshot and
  // clearing the intent. Revalidate the original with its new ctime.
  const candidate = file ?? live;
  if (!candidate.isFile() || !live.isFile() || candidate.size <= link.archive.end
    || live.nlink !== candidate.nlink || (live.nlink !== 1n && live.nlink !== 2n)) throw new Error("Invalid archive files");
  const target = file ? snapshot : path;
  const digest = createHash("sha256");
  const handle = await openReadOnlyFile(target);
  try {
    checkVersion(candidate, await handle.stat({ bigint: true }));
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) digest.update(chunk);
  } finally {
    await handle.close();
  }
  checkVersion(candidate, lstatSync(target, { bigint: true }));
  checkVersion(live, lstatSync(path, { bigint: true }));
  if (proof(candidate, digest.digest("hex")) !== link.archive.copy) throw new Error("Archive integrity check failed");
  if (!file) {
    regularTranscript(path);
  } else if (live.nlink === 2n) {
    checkPair(path, snapshot, file);
    await disk.unlink(snapshot);
  } else {
    regularTranscript(path);
    const copy = historyRevision(id, regularTranscript(snapshot));
    await finishArchiveLink(pending, path, link, copy);
  }
  await disk.unlink(intent);
}
