import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { SensitiveReadEvidenceChangedError } from "../../../permissions/sensitive-paths.js";
import * as worktreeSeal from "../worktree-seal.js";
import { removeTree, writeUnder } from "./stage-fixtures.js";
import { type GitFixture, gitFixture, stageRoot } from "./stage-git-fixture.js";

function fileDigest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function worktreeListing(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory() && !(entry.parentPath === root && entry.name === ".git"))
    .map(entry => {
      const path = join(entry.parentPath, entry.name);
      return `${relative(root, path)}:${fileDigest(path)}`;
    })
    .sort();
}

describe.runIf(process.platform === "win32")("stage seal with an application junction", () => {
  withSourceHostResources();
  let dir: string | undefined;
  let fixture: GitFixture | undefined;

  afterEach(async () => {
    try {
      if (dir !== undefined) {
        const junction = join(dir, "commands");
        if (lstatSync(junction, { throwIfNoEntry: false }) !== undefined) unlinkSync(junction);
      }
      try {
        await fixture?.done();
      } finally {
        if (dir !== undefined) removeTree(dir);
      }
    } finally {
      dir = undefined;
      fixture = undefined;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it.each([["retargeted", true], ["unchanged", false]] as const)("seals only when the junction is unchanged (%s)", async (_label, retarget) => {
    dir = mkdtempSync(join(tmpdir(), "seal-junction-"));
    const junction = join(dir, "commands");
    const original = join(dir, "original");
    const replacement = join(dir, "replacement");
    mkdirSync(original);
    mkdirSync(replacement);
    symlinkSync(original, junction, "junction");
    vi.stubEnv("AVE_HOME", dir);

    const fx = gitFixture();
    fixture = fx;
    const beforeRecheck = vi.fn<() => void>();
    const handle = fx.start({ _beforeSensitivityRecheckForTest: beforeRecheck });
    expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
    const root = await stageRoot(handle, "s1");
    for (let index = 0; index < 2000; index += 1) {
      writeUnder(root, `generated/${"deep-folder-name/".repeat(6)}output-${index}.txt`, "generated\n");
    }
    writeUnder(root, ".env", "FIXTURE_VALUE=sample\n");
    writeUnder(root, "a.txt", "previously staged output\n");
    fx.userGit(root, "config", "core.splitIndex", "true");
    fx.userGit(root, "add", "--", "a.txt");

    const indexPath = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const sharedIndexes = () => readdirSync(dirname(indexPath)).filter(name => name.startsWith("sharedindex.")).sort();
    expect(fx.userGit(root, "rev-parse", "--shared-index-path")).toMatch(/sharedindex\./u);
    const before = {
      head: fx.userGit(root, "rev-parse", "HEAD"),
      index: fileDigest(indexPath),
      worktree: worktreeListing(root),
      entries: fx.userGit(root, "ls-files", "--stage"),
      shared: sharedIndexes(),
    };
    expect(before.shared.length).toBeGreaterThan(0);

    beforeRecheck.mockClear();
    if (retarget) {
      beforeRecheck.mockImplementation(() => {
        unlinkSync(junction);
        symlinkSync(replacement, junction, "junction");
      });
    }
    const scan = vi.spyOn(worktreeSeal, "sensitiveStagePaths");
    const result = await handle.provider.seal(handle.run, "s1");
    expect(beforeRecheck).toHaveBeenCalledOnce();
    if (retarget) {
      expect(result).toEqual({ ok: false, code: "workspace-unavailable" });
      expect(scan.mock.results).toEqual([{ type: "throw", value: expect.any(SensitiveReadEvidenceChangedError) }]);
      expect(scan.mock.results[0]?.value).toHaveProperty("message", "Sensitive path evidence changed during the scan");
      expect(fx.userGit(root, "rev-parse", "HEAD")).toBe(before.head);
      expect(fileDigest(indexPath)).toBe(before.index);
      expect(worktreeListing(root)).toEqual(before.worktree);
      expect(sharedIndexes()).toEqual(before.shared);
      expect(fx.userGit(root, "ls-files", "--stage")).toBe(before.entries);
    } else {
      expect(result).toMatchObject({ ok: true, sealCommit: expect.any(String) });
    }
  }, 180_000);
});
