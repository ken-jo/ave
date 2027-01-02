import { closeSync, fchmodSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openFeatureNamespace } from "./storage/feature-namespace.js";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "../lib/atomic-file.js";
import { AveHomeConfigurationNotOwnerError, setAveHomeConfigurationOwner } from "../shared/ave-home-configuration-access.js";
import { requireAveHomeEffectSeal } from "../shared/ave-home.js";
import { SessionCoreStartupError } from "./session-core.js";
import { attachSessionCore, sessionCore } from "./session-runtime.js";
import { windowsQueryCore } from "./windows-paths/query-core.js";

// Keep ownership until the OS process exits, including after a cleanup timeout.
let processLock: Database.Database | undefined;
let acquiring = false;

/** Whether this process holds the host instance lock now. */
export function isHostInstanceLockHeld(): boolean {
  return processLock?.open === true && processLock.inTransaction && (windowsQueryCore()?.ownsProfile ?? true);
}

// A kernel-backed exclusive transaction survives event-loop pauses.
export async function acquireHostInstanceLock(): Promise<void> {
  if (processLock || acquiring) throw new Error("host-already-running");
  acquiring = true;
  try {
    await acquire();
  } finally {
    acquiring = false;
  }
}

async function acquire(): Promise<void> {
  if (process.platform === "win32") requireAveHomeEffectSeal();
  const namespace = openFeatureNamespace("host-runtime", undefined, { role: "ordinary" });
  const core = windowsQueryCore();
  const directory = core ? namespace.dir : await namespace.childDir(".");
  if (process.platform !== "win32" && (statSync(directory).mode & 0o777) !== PRIVATE_DIR_MODE) {
    throw new Error("host-ownership-directory-not-private");
  }
  const path = join(directory, "instance.sqlite");
  // SQLite's lifetime lock must keep this inode: replacing it with an atomic writer would let a second host lock a different file at the same path.
  let database: Database.Database | undefined;
  try {
    if (core) {
      // Rust reserves the only writer. Hold a read transaction until host exit
      // so even older clients cannot start if the owner dies during cleanup.
      try {
        await core.acquireProfile(() => {
          const reader = new Database(path, { timeout: 0, readonly: true, fileMustExist: true });
          database = reader;
          reader.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
          if (!reader.inTransaction || reader.pragma("journal_mode", { simple: true }) !== "delete") {
            throw new AveHomeConfigurationNotOwnerError();
          }
        });
      } catch (error) {
        // Reader setup or confirmation can fail after the writer was reserved.
        // Drain that connection before a failed desktop or headless boot returns.
        await core.shutdown()?.catch(() => {});
        if (error instanceof SessionCoreStartupError) throw error;
        throw new AveHomeConfigurationNotOwnerError();
      }
    } else {
      const descriptor = openSync(path, "a", PRIVATE_FILE_MODE);
      try {
        if (process.platform !== "win32") fchmodSync(descriptor, PRIVATE_FILE_MODE);
      } finally {
        closeSync(descriptor);
      }
      database = new Database(path, { timeout: 0 });
      database.exec("BEGIN EXCLUSIVE");
      const lock = database;
      await attachSessionCore(() => lock.open && lock.inTransaction);
    }
    if (!database) throw new AveHomeConfigurationNotOwnerError();
    processLock = database;
    const runtime = sessionCore();
    setAveHomeConfigurationOwner({
      hasSingleInstanceLock: isHostInstanceLockHeld,
      // The reader survives a lost Rust peer. It cannot authorize a write.
      hasProfileReader: () => runtime !== undefined && runtime === sessionCore()
        && processLock?.open === true && processLock.inTransaction,
    });
  } catch (error) {
    database?.close();
    const code = (error as { code?: string }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      throw new AveHomeConfigurationNotOwnerError();
    }
    throw error;
  }
}
