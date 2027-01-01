import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const unreadable = vi.hoisted(() => ({ path: "", code: "", left: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const native = Object.assign((path: string) => {
    if (path === unreadable.path && unreadable.left > 0) {
      unreadable.left -= 1;
      throw Object.assign(new Error(unreadable.code), { code: unreadable.code });
    }
    return real.realpathSync.native(path);
  }, real.realpathSync.native);
  return { ...real, realpathSync: Object.assign((path: string) => real.realpathSync(path), real.realpathSync, { native }) };
});

const { withSharedLookups } = await import("../../shared/local-path-io.js");
const { canonicalizePathForMatch } = await import("../sensitive-paths.js");

// A path that cannot be read is judged by its asked spelling. That stand-in may not serve the next asker too.
describe.skipIf(process.platform === "win32")("a failed lookup among shared ones", () => {
  let root: string;
  let link: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-failed-lookup-")));
    link = join(root, "link");
    mkdirSync(join(root, "folder"));
    symlinkSync(join(root, "folder"), link);
  });
  afterEach(() => {
    unreadable.left = 0;
    rmSync(root, { recursive: true, force: true });
  });

  it.each(["EIO", "EACCES"])("is made again by the next asker after %s", (code) => {
    withSharedLookups(() => {
      Object.assign(unreadable, { path: link, code, left: 1 });
      expect(canonicalizePathForMatch(link)).toBe(`${canonicalizePathForMatch(root)}/link`);
      expect(canonicalizePathForMatch(link)).toBe(canonicalizePathForMatch(join(root, "folder")));
    });
  });

  it("is an answer when it says that nothing is there", () => {
    withSharedLookups(() => {
      Object.assign(unreadable, { path: link, code: "ENOENT", left: 2 });
      canonicalizePathForMatch(link);
      canonicalizePathForMatch(link);
      expect(unreadable.left).toBe(1);
    });
  });
});
