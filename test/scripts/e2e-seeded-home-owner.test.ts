// The seeded e2e home's link refusal, which runs before an elevated Windows run re-owns the tree.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertNoSeededLinks } from "../e2e/ui/seeded-home-owner.js";

const roots: string[] = [];

function seededHome(): string {
  const root = mkdtempSync(join(tmpdir(), "ave-seeded-home-owner-"));
  roots.push(root);
  mkdirSync(join(root, "home", ".ave", "sessions"), { recursive: true });
  writeFileSync(join(root, "home", ".ave", "sessions", "seed.jsonl"), "{}\n");
  mkdirSync(join(root, "outside"));
  return join(root, "home");
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("seeded home links", () => {
  it("accepts a plain seeded tree", () => {
    expect(() => assertNoSeededLinks(seededHome())).not.toThrow();
  });

  it("refuses a planted junction anywhere in the tree", () => {
    const home = seededHome();
    const link = join(home, ".ave", "sessions", "escape");
    // A junction needs no privilege on Windows; elsewhere the same call makes a directory symlink.
    symlinkSync(join(home, "..", "outside"), link, "junction");
    expect(() => assertNoSeededLinks(home)).toThrow(`The seeded home contains a link or junction: ${link}`);
  });
});
