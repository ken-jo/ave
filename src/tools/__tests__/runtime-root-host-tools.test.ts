/**
 * Every Ave process's container runtime root (the shared parent of the per-process roots, and on Windows the one root)
 * is Ave's own state. A host file tool runs in the main process, so it must not open anything there: on Linux, opening
 * and closing an instance lock file in the process that holds it drops that process's POSIX lock, and another
 * instance's start-up sweep may then remove a live root.
 */
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { configureHostResources } from "../../main/host-resources.js";

import { mxcRuntimeRootFloorPath } from "../../permissions/mxc-runtime-root.js";
import { getHostReadDenyFloor, protectedReadDenyMatcher } from "../../permissions/os-sandbox.js";
import { sqliteInstanceLocks } from "../../permissions/runtime-instance-locks.js";
import { ensureFileAccess } from "../file-access-policy.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { canonicalizePathForMatch, createAveRuntimeAreaMatcher, isAdmissionDeniedPath } from "../../permissions/sensitive-paths.js";
import { validateShellCommandPathPolicy } from "../shell-path-policy.js";
import { DeleteFileTool, GrepFilesTool, ListFilesTool, MoveFileTool, ReadFileTool, WriteFileTool } from "../file-tools.js";

const uid = process.getuid?.() ?? -1;
const sqlite = createRequire(import.meta.url).resolve("better-sqlite3");

let floor: string;
let lock: string;
const ctx = () => ({ cwd: join(floor, ".."), extraAllowedDirectories: [], metadata: {} });

let sharedBase: string | undefined;
let ownBase: string;

// Admission pins Windows paths through the native path helper, which the composition root configures in the app.
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

// Each test plants and removes a runtime floor, so it gets a cache of its own: the run's shared floor holds the live
// roots of other test files (on Windows it is the one established root), and removing it under them breaks them.
beforeEach(() => {
  sharedBase = process.env.AVE_TEST_SANDBOX_BASE;
  if (sharedBase === undefined) throw new Error("the test run sets AVE_TEST_SANDBOX_BASE");
  ownBase = mkdtempSync(join(sharedBase, "runtime-root-host-tools-"));
  process.env.AVE_TEST_SANDBOX_BASE = ownBase;
  floor = mxcRuntimeRootFloorPath();
  mkdirSync(join(floor, "0123abcd"), { recursive: true, mode: 0o700 });
  lock = join(floor, "0123abcd.lock");
  writeFileSync(lock, "", { mode: 0o600 });
});
afterEach(() => {
  process.env.AVE_TEST_SANDBOX_BASE = sharedBase;
  rmSync(ownBase, { recursive: true, force: true });
});

describe("host file tools and the container runtime root", () => {
  it.each(["read", "write"] as const)("refuse the %s of anything in any instance's runtime root", (effect) => {
    for (const path of [floor, lock, join(floor, "0123abcd"), join(floor, "shell-placeholders.json")]) {
      expect(ensureFileAccess(path, ctx(), effect), path).toMatchObject({ isError: true, output: expect.stringContaining("Sensitive path:") });
    }
    expect(ensureFileAccess(join(floor, "..", "other"), ctx(), effect)).toBeNull();
  });

  it("refuse read_file, list_files, write_file, move_file and delete_file there", async () => {
    const refused = { isError: true, output: expect.stringContaining("Sensitive path:") };
    expect(await new ReadFileTool().execute({ path: lock }, ctx())).toMatchObject(refused);
    expect(await new ListFilesTool().execute({ path: floor }, ctx())).toMatchObject(refused);
    expect(await new WriteFileTool().execute({ path: join(floor, "x.txt"), content: "x" }, ctx())).toMatchObject(refused);
    expect(await new MoveFileTool().execute({ sourcePath: lock, destinationPath: join(floor, "..", "moved") }, ctx())).toMatchObject(refused);
    expect(await new DeleteFileTool().execute({ path: lock }, ctx())).toMatchObject(refused);
    expect(readFileSync(lock, "utf8")).toBe("");
  });

  it("keep a renderer preview and a document observation, which the main process opens, out of it", () => {
    const covering = protectedReadDenyMatcher(getHostReadDenyFloor());
    expect(covering(lock)).toBeDefined();
    expect(covering(join(floor, "0123abcd", "staging"))).toBeDefined();
    expect(covering(join(floor, "..", "other"))).toBeUndefined();
  });

  it.runIf(process.platform !== "win32")("deny it at admission, before any approval card, for tools and shell paths", () => {
    const target = join(floor, "x.txt");
    expect(isAdmissionDeniedPath(target, "write")).toBe(floor);
    expect(isAdmissionDeniedPath(lock, "read")).toBe(floor);
    // The invocation runner's path scope hard-blocks a sensitive hit before any card (be_executor.sensitivePathBlock).
    const scope = PermissionManager.checkPathScope({
      canonicalTargets: [{ filePath: target, canonicalPath: target }], allowedDirectories: [join(floor, "..")],
      effect: "write", blockReadsOutsideWorkingDirectories: false,
    });
    expect(scope.sensitiveHit).toEqual({ filePath: target, pattern: floor });
    const above = join(floor, "..");
    expect(validateShellCommandPathPolicy(`cat ${lock}`, above, above, [], false)).toMatch(/sensitive|protected|denied/iu);
    expect(validateShellCommandPathPolicy(`cat ${join(above, "other.txt")}`, above, above, [], false)).toBeNull();
  });

  it("resolve the floor once per matcher once it exists, and again on each call until it does", () => {
    const seen: string[] = [];
    const counting = (path: string) => { seen.push(path); return canonicalizePathForMatch(path); };
    const paths = Array.from({ length: 50 }, (_, index) => join(floor, "..", `file-${index}.txt`));
    const settled = createAveRuntimeAreaMatcher(counting);
    for (const path of paths) expect(settled(path)).toBeNull();
    expect(settled(lock)).toBe(floor);
    expect(seen.filter((path) => path === floor)).toHaveLength(1);

    rmSync(floor, { recursive: true, force: true });
    seen.length = 0;
    const early = createAveRuntimeAreaMatcher(counting);
    expect(early(paths[0] as string)).toBeNull();
    expect(early(paths[1] as string)).toBeNull();
    // Absent, the floor is not settled: no stale answer is kept for when it appears.
    expect(seen.filter((path) => path === floor)).toHaveLength(2);
    mkdirSync(join(floor, "0123abcd"), { recursive: true, mode: 0o700 });
    expect(early(lock)).toBe(floor);
    expect(early(paths[2] as string)).toBeNull();
    expect(seen.filter((path) => path === floor)).toHaveLength(3);
  });

  it("pass over the runtime root in a search started above it", async () => {
    writeFileSync(join(floor, "0123abcd", "note.txt"), "needle-in-runtime\n");
    writeFileSync(join(floor, "..", "visible.txt"), "needle-outside\n");
    const result = await new GrepFilesTool().execute({ pattern: "needle", path: join(floor, "..") }, ctx());
    expect(result.output).toContain("needle-outside");
    expect(result.output).not.toContain("needle-in-runtime");
  });

  /** Whether another process can take the instance lock at `path` now (an exclusive SQLite transaction). */
  function anotherProcessCanLock(path: string): boolean {
    const probe = spawnSync(process.execPath, ["-e", `const Database = require(${JSON.stringify(sqlite)});
      try { new Database(${JSON.stringify(path)}, { timeout: 0 }).exec("BEGIN EXCLUSIVE"); process.stdout.write("free"); }
      catch (error) { process.stdout.write(error.code); }`], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8" });
    if (probe.stdout !== "free" && probe.stdout !== "SQLITE_BUSY") throw new Error(`lock probe failed: ${probe.stdout}${probe.stderr}`);
    return probe.stdout === "free";
  }

  it.runIf(process.platform === "linux")("leave this process's Linux instance lock held after a refused read", async () => {
    rmSync(lock);
    const held = sqliteInstanceLocks(uid).create(lock);
    expect(held).toBeDefined();
    try {
      expect(anotherProcessCanLock(lock)).toBe(false);
      expect(await new ReadFileTool().execute({ path: lock }, ctx())).toMatchObject({ isError: true });
      expect(anotherProcessCanLock(lock)).toBe(false);
      // Control: an open and close of the file in this process is what drops the lock, and the probe sees it.
      closeSync(openSync(lock, "r"));
      expect(anotherProcessCanLock(lock)).toBe(true);
    } finally {
      held?.release();
    }
  });
});
