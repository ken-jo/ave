/**
 * A macOS runtime root removed while Ave runs is established again, but only by creating it: a directory that
 * appears at the root's path between the removal being seen and the creation is another's, and is refused.
 */
import * as fs from "node:fs";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  AVE_APP_ID, _forgetMxcRuntimeRootForTest, createMxcRunStaging, establishMxcRuntimeRoot, type MxcRuntimeHost,
} from "../mxc-runtime-root.js";

/** When set, the next creation of this path is beaten by another directory made at the same path first. */
const intruder = vi.hoisted(() => ({ path: undefined as string | undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const mkdirSync = ((path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (intruder.path !== undefined && String(path) === intruder.path) {
      intruder.path = undefined;
      // Private and this account's, so only its being a different directory can refuse it.
      actual.mkdirSync(path, { mode: 0o700 });
    }
    return actual.mkdirSync(path, options);
  }) as typeof actual.mkdirSync;
  return { ...actual, mkdirSync, default: { ...actual, mkdirSync } };
});

let scratch: string;
let host: MxcRuntimeHost;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "ave-rt-race-")));
  const home = join(scratch, "user", ".ave");
  fs.mkdirSync(home, { recursive: true });
  host = {
    platform: "darwin", cacheHome: join(scratch, "cache"), uid: process.getuid?.() ?? -1, pid: process.pid, aveHome: home,
    processExists: (pid) => pid === process.pid, processStart: (pid) => (pid === process.pid ? "self-start" : null),
  };
});

afterEach(() => {
  intruder.path = undefined;
  _forgetMxcRuntimeRootForTest(host.cacheHome);
  rmSync(scratch, { recursive: true, force: true });
});

it.runIf(process.platform === "darwin")("refuses a directory that takes a removed root's place before it is created again", () => {
  const root = establishMxcRuntimeRoot(host);
  rmSync(join(host.cacheHome, AVE_APP_ID), { recursive: true });
  intruder.path = root;
  expect(() => createMxcRunStaging(host)).toThrow(/no longer the directory established/u);
  expect(intruder.path).toBeUndefined();
});
