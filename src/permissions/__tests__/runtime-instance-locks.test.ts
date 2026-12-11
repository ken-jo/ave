/**
 * The instance lock adapters hold a lock the kernel drops when the holding process dies, however it dies: a second
 * process sees it held while the first runs, and free once it is killed.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FLOCK_INSTANCE_LOCKS, SQLITE_INSTANCE_LOCKS } from "../runtime-instance-locks.js";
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
  ["flock", FLOCK_INSTANCE_LOCKS, process.platform === "darwin"],
  ["sqlite", SQLITE_INSTANCE_LOCKS, process.platform === "darwin" || process.platform === "linux"],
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
      expect(locks.claim(path, uid)).toBeUndefined();
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    const claimed = locks.claim(path, uid);
    expect(claimed).toBeDefined();
    claimed?.release();
  }, 30_000);

  it.runIf(supported)("creates a lock exclusively and holds it until released", () => {
    const path = join(scratch, "0000beef.lock");
    const created = locks.create(path, uid);
    expect(created?.isAtPath()).toBe(true);
    expect(locks.create(path, uid)).toBeUndefined();
    expect(locks.claim(path, uid)).toBeUndefined();
    created?.release();
    created?.release();
    const claimed = locks.claim(path, uid);
    expect(claimed).toBeDefined();
    claimed?.remove();
    const again = locks.create(path, uid);
    expect(again).toBeDefined();
    again?.release();
  });
});
