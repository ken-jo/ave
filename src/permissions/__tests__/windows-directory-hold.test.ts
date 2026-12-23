import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { t } from "../../i18n/index.js";
import { holdGitFolders } from "../windows-directory-hold.js";

const drive = vi.hoisted(() => ({ type: 3 }));
vi.mock("../../shared/windows-drive-type.js", async original => ({
  ...await original<typeof import("../../shared/windows-drive-type.js")>(), windowsDriveType: () => drive.type,
}));

describe("Git folder hold", () => {
  let base: string;
  const project = (name: string): string => {
    const root = join(base, name);
    mkdirSync(join(root, ".git"), { recursive: true });
    return root;
  };
  beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), "git-folder-hold-"))); drive.type = 3; });
  afterEach(async () => { await cleanupTmpDir(base); });

  it("holds the Git folder of each root once and closes every one on release", () => {
    const [first, second] = [project("first"), project("second")];
    const close = vi.fn();
    const open = vi.fn((_path: string) => close);
    const release = holdGitFolders([first, second, first], open);
    expect(open.mock.calls).toEqual([[join(first, ".git")], [join(second, ".git")]]);
    expect(close).not.toHaveBeenCalled();
    release();
    release();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("opens nothing for a missing Git folder or a linked checkout's file", () => {
    const linked = join(base, "linked");
    mkdirSync(linked);
    writeFileSync(join(linked, ".git"), "gitdir: elsewhere\n");
    const open = vi.fn(() => () => {});
    holdGitFolders([base, linked, join(linked, ".git")], open)();
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "failing"] as const)("refuses on a fixed drive when the open is %s and closes the earlier ones", mode => {
    const close = vi.fn();
    const open = vi.fn<(path: string) => (() => void) | undefined>().mockReturnValueOnce(close).mockImplementationOnce(() => {
      if (mode === "failing") throw new Error("open failed");
      return undefined;
    });
    expect(() => holdGitFolders([project("first"), project("second")], open)).toThrow(t("sandboxPolicy.windowsGitFolderInUse"));
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([["unknown or network", 0], ["removable", 2], ["remote", 4]] as const)("goes on without a hold on a drive of type %s", (_name, type) => {
    drive.type = type;
    expect(() => holdGitFolders([project("first")], () => undefined)()).not.toThrow();
  });
});
