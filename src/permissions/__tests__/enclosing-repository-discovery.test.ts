import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { runGitProbeAsync } from "../../shared/host-git-probe.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";
import { configureEnclosingRepository, discoverEnclosingRepository, seatbeltSupportsEnclosingMetadata } from "../enclosing-repository-discovery.js";

vi.mock("../../shared/verified-executable.js", () => ({
  resolveVerifiedExecutable: () => ({ executable: "git" }),
}));
vi.mock("../../shared/host-git-probe.js", () => ({ runGitProbeAsync: vi.fn() }));
vi.mock("../../shared/windows-path-facts.js", async original => ({
  ...await original<typeof import("../../shared/windows-path-facts.js")>(),
  readWindowsDacls: (paths: string[]) => paths.map(path => ({
    exists: true, canonical: path, attributes: 0, reparseTag: 0, ancestors: [],
    volumeSerial: "1", fileId: statSync(path, { bigint: true }).ino.toString(),
    currentUserSid: "owner", dacl: { owner: "owner" },
  })),
}));

it.runIf(process.platform === "win32").each(["foreign", "linked", "wrong linked backlink", "submodule", "wrong submodule backlink"] as const)(
  "checks metadata association for a %s gitfile", async mode => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-gitfile-association-")));
    const superproject = join(base, "super");
    const superGitdir = join(superproject, ".git");
    const root = join(superproject, "checkout");
    const project = join(root, "project");
    const marker = join(root, ".git");
    const linked = mode === "linked" || mode === "wrong linked backlink";
    const common = linked || mode === "foreign" ? join(base, "other", ".git") : join(superGitdir, "modules", "module-name");
    const gitdir = linked ? join(common, "worktrees", "active") : common;
    setWindowsDriveQueryForTest(() => "\\Device\\HarddiskVolume1");
    configureEnclosingRepository(() => true);
    try {
      for (const path of [project, superGitdir, gitdir, join(common, "objects"), join(common, "refs")]) {
        mkdirSync(path, { recursive: true });
      }
      const worktree = relative(gitdir, mode === "wrong submodule backlink" ? superproject : root);
      writeFileSync(marker, `gitdir: ${relative(root, gitdir)}\n`);
      writeFileSync(join(common, "config"), linked || mode === "foreign" ? "[core]\n\tbare = false\n"
        : `[core]\n\tworktree = ${worktree.replaceAll("\\", "/")}\n`);
      writeFileSync(join(common, "HEAD"), "ref: refs/heads/main\n");
      if (linked) {
        const backlink = mode === "linked" ? marker : join(superproject, ".git");
        writeFileSync(join(gitdir, "gitdir"), `${backlink}\n`);
        writeFileSync(join(gitdir, "commondir"), "../..\n");
        writeFileSync(join(gitdir, "HEAD"), "ref: refs/heads/linked\n");
      }
      vi.mocked(runGitProbeAsync).mockImplementation(async (_executable, args) => {
        if (args.includes("--get-all")) return { exitCode: 0, stdout: `${worktree}\0` };
        if (args.includes("--file")) return { exitCode: 1, stdout: "" };
        return { exitCode: 0, stdout: `${[
          root, gitdir, common, join(gitdir, "HEAD"), join(common, "objects"), join(common, "config"), join(gitdir, "config.worktree"),
        ].join("\n")}\n` };
      });
      const grant = await discoverEnclosingRepository(project, project);
      if (mode === "linked" || mode === "submodule") {
        expect(grant).toMatchObject({ root, gitdir, common });
        expect(grant?.rows.writableRoots).toContain(gitdir);
      } else {
        expect(grant).toBeUndefined();
        if (mode === "foreign") expect(runGitProbeAsync).not.toHaveBeenCalled();
      }
    } finally {
      configureEnclosingRepository(() => false);
      setWindowsDriveQueryForTest();
      vi.mocked(runGitProbeAsync).mockReset();
      await cleanupTmpDir(base);
    }
  },
);

it("requires both Seatbelt metadata directories to be inside the enclosing worktree", () => {
  const root = join(tmpdir(), "repo");
  const gitdir = join(root, ".git");
  const external = join(tmpdir(), "other", ".git");
  expect(seatbeltSupportsEnclosingMetadata({ root, gitdir, common: gitdir })).toBe(true);
  expect(seatbeltSupportsEnclosingMetadata({ root, gitdir, common: external })).toBe(false);
  expect(seatbeltSupportsEnclosingMetadata({ root, gitdir: external, common: gitdir })).toBe(false);
});
