/**
 * The per-process root manager never leaves a lock held after it gives a root up: a refusal after the root's lock was
 * taken releases it, a sweep releases what it claimed whatever its reconciliation does, and an unreadable parent is no
 * failure, only nothing to sweep.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { MxcRuntimeRootError } from "../mxc-runtime-floor.js";
import {
  claimStaleInstanceRoots, createInstanceRoot, posixInstanceRootPlatform, removeExitedInstanceRoots,
  type HeldInstanceLock, type InstanceLockAdapter, type InstanceRootPlatform,
} from "../runtime-instance-root.js";

const uid = process.getuid?.() ?? -1;

/** Locks that always succeed, recording each release. */
function recordingLocks(): InstanceLockAdapter & { held: Set<string> } {
  const held = new Set<string>();
  const take = (path: string): HeldInstanceLock => {
    held.add(path);
    return { path, isAtPath: () => held.has(path), remove: () => held.delete(path), release: () => held.delete(path) };
  };
  return { held, create: (path) => { writeFileSync(path, "", { flag: "wx" }); return take(path); }, claim: take };
}

let parent: string;
beforeEach(() => { parent = realpathSync(mkdtempSync(join(tmpdir(), "ave-instance-root-"))); });
afterEach(() => { rmSync(parent, { recursive: true, force: true }); });

it.runIf(process.platform !== "win32")("releases the new lock when the created root cannot be proved private", () => {
  const locks = recordingLocks();
  const posix = posixInstanceRootPlatform(uid, locks);
  const platform: InstanceRootPlatform = { ...posix, provePrivateDirectory: () => { throw new MxcRuntimeRootError("not private"); } };
  expect(() => createInstanceRoot(parent, platform)).toThrow("not private");
  expect(locks.held.size).toBe(0);
});

it.runIf(process.platform !== "win32")("releases the new lock when the root cannot be created", () => {
  const locks = recordingLocks();
  const platform: InstanceRootPlatform = {
    ...posixInstanceRootPlatform(uid, locks),
    makePrivateDirectory: () => { throw Object.assign(new Error("no space"), { code: "ENOSPC" }); },
  };
  expect(() => createInstanceRoot(parent, platform)).toThrow(/could not be created/u);
  expect(locks.held.size).toBe(0);
});

it.runIf(process.platform !== "win32")("releases every claimed lock when deciding whether to keep a root throws", () => {
  for (const id of ["0000000a", "0000000b"]) {
    mkdirSync(join(parent, id));
    writeFileSync(join(parent, `${id}.lock`), "");
  }
  const locks = recordingLocks();
  const warned: string[] = [];
  removeExitedInstanceRoots(parent, posixInstanceRootPlatform(uid, locks), undefined,
    () => { throw new Error("unreadable"); }, (id) => warned.push(id));
  expect(warned.sort()).toEqual(["0000000a", "0000000b"]);
  expect(locks.held.size).toBe(0);
});

it("finds nothing to claim, without failing, under a parent it cannot list", () => {
  const locks = recordingLocks();
  expect(claimStaleInstanceRoots(join(parent, "absent"), posixInstanceRootPlatform(uid, locks), undefined, () => undefined)).toEqual([]);
});
