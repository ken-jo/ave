import { join } from "node:path";
import { getBuiltinModule } from "node:process";

type Cleanup = () => void | Promise<void>;

const SRT_WIN_BIN_ENTRY_LIMIT = 16;

/** Report bounded private helper directory state without carrying the raw filesystem error. */
export function srtWinCopyCleanupError(directory: string, error: unknown): Error {
  const bin = join(directory, "bin");
  const failure = error as NodeJS.ErrnoException | undefined;
  if (failure?.code !== "ENOTEMPTY" || failure.syscall !== "rmdir" || failure.path !== bin) {
    return new Error("[sandbox-copy-cleanup] private helper directory removal failed");
  }

  const { lstatSync, opendirSync } = getBuiltinModule("node:fs");
  let observation = "entries=unavailable";
  try {
    if (lstatSync(bin, { throwIfNoEntry: false })?.isDirectory()) {
      const entries = opendirSync(bin, { bufferSize: SRT_WIN_BIN_ENTRY_LIMIT });
      try {
        let entryCount = 0;
        let imageListed = false;
        while (entryCount < SRT_WIN_BIN_ENTRY_LIMIT) {
          const entry = entries.readSync();
          if (entry === null) break;
          entryCount += 1;
          imageListed ||= entry.name === "srt-win.exe";
        }
        const entryCountCapped = entryCount === SRT_WIN_BIN_ENTRY_LIMIT && entries.readSync() !== null;
        observation = `imageListed=${imageListed} entryCount=${entryCount} entryCountCapped=${entryCountCapped}`;
      } finally {
        entries.closeSync();
      }
    }
  } catch { /* The directory may have disappeared. */ }
  return Object.assign(new Error(`[sandbox-copy-cleanup] code=ENOTEMPTY syscall=rmdir ${observation}`),
    { code: "ENOTEMPTY", syscall: "rmdir" });
}

/** Close all owners before removing their fixtures, preserving failures from both stages. */
export async function cleanupAfterClosing(closes: readonly Cleanup[], cleanup: readonly Cleanup[]): Promise<void> {
  const failures: unknown[] = [];
  try {
    const results = await Promise.allSettled(closes.map(async (close) => close()));
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  } finally {
    for (const action of cleanup) {
      try {
        await action();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Fixture teardown failed");
}
