import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeCliCommandFs } from "../cli-command-runtime.js";

describe("the command folder on disk", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("removes an empty folder and refuses one that still holds a file", () => {
    root = mkdtempSync(join(tmpdir(), "cli-command-fs-"));
    const empty = join(root, "empty");
    const full = join(root, "full");
    mkdirSync(empty);
    mkdirSync(full);
    writeFileSync(join(full, "other.exe"), "x");
    expect(nodeCliCommandFs.isDirectory(empty)).toBe(true);
    nodeCliCommandFs.removeEmptyDir(empty);
    expect(existsSync(empty)).toBe(false);
    expect(nodeCliCommandFs.isDirectory(empty)).toBe(false);
    expect(() => nodeCliCommandFs.removeEmptyDir(full)).toThrow();
    expect(existsSync(join(full, "other.exe"))).toBe(true);
  });
});
