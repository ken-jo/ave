import { fstatSync, mkdtempSync, promises as fs, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { writeNativeExecutable } from "../../__tests__/support/native-executable.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { hashExecutableFile, openExecutableFile } from "../codex-executable-artifact.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

it.each(["opening", "hashing"] as const)("refuses an identity change beyond number precision while %s", async (stage) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-native-artifact-")));
  roots.push(root);
  const target = writeNativeExecutable(join(root, "program"));
  const lstat = fs.lstat.bind(fs);
  const open = fs.open.bind(fs);
  const originalIno = 2n ** 60n;
  vi.spyOn(fs, "lstat").mockImplementation((async (path: string, options: { bigint: true }) => {
    const result = await lstat(path, options);
    if (path === target) Object.defineProperty(result, "ino", { value: originalIno });
    return result;
  }) as typeof fs.lstat);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    let calls = 0;
    vi.spyOn(handle, "stat").mockImplementation((async () => {
      const result = fstatSync(handle.fd, { bigint: true });
      const changed = stage === "opening" || ++calls >= 3;
      Object.defineProperty(result, "ino", { value: originalIno + (changed ? 1n : 0n) });
      return result;
    }) as unknown as typeof handle.stat);
    return handle;
  });
  const reading = async () => {
    const handle = await openExecutableFile(target);
    try { return await hashExecutableFile(handle); } finally { await handle.close(); }
  };
  await expect(reading()).rejects.toThrow(`Executable changed while ${stage}`);
});
