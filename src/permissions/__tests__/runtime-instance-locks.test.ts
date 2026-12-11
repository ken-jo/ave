/**
 * The instance lock adapters hold a lock the kernel drops when the holding process dies, however it dies: a second
 * process sees it held while the first runs, and free once it is killed.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { flockInstanceLocks, sqliteInstanceLocks } from "../runtime-instance-locks.js";
import { MxcRuntimeRootUnsupportedFilesystemError } from "../mxc-runtime-floor.js";
import type { InstanceLockAdapter } from "../runtime-instance-root.js";

const uid = process.getuid?.() ?? -1;
const sqlite = createRequire(import.meta.url).resolve("better-sqlite3");

/** A child holding the lock at `path` the way the adapter takes it, until it is killed. */
const HOLDERS: Record<string, (path: string) => string> = {
  flock: (path) => `const fs = require("node:fs");
    fs.openSync(${JSON.stringify(path)}, fs.constants.O_RDWR | fs.constants.O_NONBLOCK | 0x20);
    process.stdout.write("held\\n"); setInterval(() => {}, 1000);`,
  sqlite: (path) => `const Database = require(${JSON.stringify(sqlite)});
    // Kept reachable: a collected connection is closed, and its lock released, by its finalizer.
    globalThis.held = new Database(${JSON.stringify(path)}, { timeout: 0 });
    globalThis.held.exec("BEGIN EXCLUSIVE");
    process.stdout.write("held\\n"); setInterval(() => {}, 1000);`,
};

const adapters: [string, InstanceLockAdapter, boolean][] = [
  ["flock", flockInstanceLocks(uid), process.platform === "darwin"],
  ["sqlite", sqliteInstanceLocks(uid), process.platform === "darwin" || process.platform === "linux"],
];

let scratch: string;
beforeEach(() => { scratch = realpathSync(mkdtempSync(join(tmpdir(), "ave-instance-lock-"))); });
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

describe.each(adapters)("the %s instance lock", (name, locks, supported) => {
  it.runIf(supported)("is held while another process holds it, and free once that process is killed", async () => {
    const path = join(scratch, "0000abcd.lock");
    writeFileSync(path, "", { mode: 0o600 });
    // As Node: the Electron test runner's own binary, with the same native module ABI.
    const child = spawn(process.execPath, ["-e", (HOLDERS[name] as (path: string) => string)(path)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (chunk: Buffer) => { if (chunk.toString().includes("held")) resolve(); });
        child.once("exit", (code) => reject(new Error(`holder exited with ${code}`)));
      });
      expect(locks.claim(path)).toBeUndefined();
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    const claimed = locks.claim(path);
    expect(claimed).toBeDefined();
    claimed?.release();
  }, 30_000);

  it.runIf(supported)("creates a lock exclusively and holds it until released", () => {
    const path = join(scratch, "0000beef.lock");
    const created = locks.create(path);
    expect(created?.isAtPath()).toBe(true);
    expect(locks.create(path)).toBeUndefined();
    expect(locks.claim(path)).toBeUndefined();
    created?.release();
    created?.release();
    const claimed = locks.claim(path);
    expect(claimed).toBeDefined();
    claimed?.remove();
    const again = locks.create(path);
    expect(again).toBeDefined();
    again?.release();
  });
});

const posix = process.platform === "darwin" || process.platform === "linux";
const openReal = (path: string) => new Database(path, { timeout: 0, fileMustExist: true });

describe.runIf(posix)("the SQLite instance lock's races and limits", () => {
  it("takes the next name when another start-up's sweep removes the new lock file before it is opened", () => {
    const path = join(scratch, "0000cafe.lock");
    const swept = sqliteInstanceLocks(uid, (file) => { unlinkSync(file); return openReal(file); });
    expect(swept.create(path)).toBeUndefined();
    expect(existsSync(path)).toBe(false);
  });

  it("claims nothing once the lock file left the name", () => {
    expect(sqliteInstanceLocks(uid).claim(join(scratch, "0000dead.lock"))).toBeUndefined();
  });

  it("refuses a filesystem whose locks are always busy as unsupported, and leaves no lock file behind", () => {
    // As on an NFS mount without locking: SQLite reports ENOLCK as busy, on every file.
    const noLocks = sqliteInstanceLocks(uid, (file) => {
      const database = openReal(file);
      return Object.assign(Object.create(database) as Database.Database, {
        exec: () => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); },
        close: () => database.close(),
      });
    });
    expect(() => noLocks.create(join(scratch, "0000f00d.lock"))).toThrow(MxcRuntimeRootUnsupportedFilesystemError);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it.each([
    ["SQLITE_NOLFS", MxcRuntimeRootUnsupportedFilesystemError],
    ["SQLITE_IOERR_LOCK", MxcRuntimeRootUnsupportedFilesystemError],
    ["SQLITE_IOERR", Error],
  ] as const)("leaves no lock file behind when taking a new lock fails with %s", (code, kind) => {
    const failing = sqliteInstanceLocks(uid, () => { throw Object.assign(new Error(code), { code }); });
    expect(() => failing.create(join(scratch, "0000beef.lock"))).toThrow(kind);
    expect(readdirSync(scratch)).toEqual([]);
  });
});
