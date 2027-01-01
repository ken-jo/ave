import { mkdirSync, mkdtempSync, writeFileSync, type BigIntStats } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { readStableRegularFileUtf8 } from "../stable-regular-file.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, openSync: vi.fn(actual.openSync), lstatSync: vi.fn(actual.lstatSync) };
});

let folder = "";
let file = "";
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "ave-stable-file-"));
  file = join(folder, "a.txt");
  writeFileSync(file, "text");
  vi.mocked(fs.openSync).mockClear();
});
afterEach(() => cleanupTmpDir(folder));

const read = (path = file): string | null => readStableRegularFileUtf8(path, 100, "sample");
/** The first look at the path finds `entry`. */
const firstSeen = (entry: Partial<BigIntStats>): void => { vi.mocked(fs.lstatSync).mockReturnValueOnce(entry as BigIntStats); };

it("reads a plain file and gives null for a missing one", () => {
  expect(read()).toBe("text");
  expect(read(join(folder, "none"))).toBeNull();
});

it("refuses what is no plain file before opening it", () => {
  firstSeen({ isFile: () => false, isSymbolicLink: () => true });
  expect(() => read()).toThrow("sample path is not a stable regular file");
  mkdirSync(join(folder, "b"));
  expect(() => read(join(folder, "b"))).toThrow("sample path is not a stable regular file");
  expect(fs.openSync).not.toHaveBeenCalled();
});

it("refuses a file that is not the one seen first", () => {
  firstSeen({ isFile: () => true, isSymbolicLink: () => false, dev: 1n, ino: 1n });
  expect(() => read()).toThrow("sample path is not a stable regular file");
});
