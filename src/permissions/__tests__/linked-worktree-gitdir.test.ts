import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { linkedWorktreeGitReads, validateLinkedWorktreeGitdir } from "../linked-worktree-gitdir.js";

let base: string;
let main: string;
let worktree: string;
let gitdir: string;
let common: string;

function git(cwd: string, args: readonly string[]): void {
  const emptyConfig = join(base, "empty.gitconfig");
  writeFileSync(emptyConfig, "");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=", "-c", "maintenance.auto=false", ...args], {
    cwd, stdio: "ignore", env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: emptyConfig, GIT_TERMINAL_PROMPT: "0" },
  });
}

// Git marks a Windows gitfile hidden, which a plain overwrite refuses.
function forgeGitfile(text: string): void {
  rmSync(join(worktree, ".git"), { force: true });
  writeFileSync(join(worktree, ".git"), text);
}

const key = (path: string): string => process.platform === "win32" ? path.toLowerCase() : path;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ave-linked-gitdir-")));
  main = join(base, "main");
  worktree = join(base, "linked");
  mkdirSync(main);
  git(main, ["init", "-q"]);
  git(main, ["commit", "-q", "--allow-empty", "-m", "init"]);
  git(main, ["worktree", "add", "-q", "--detach", worktree, "HEAD"]);
  common = realpathSync(join(main, ".git"));
  gitdir = realpathSync(join(common, "worktrees", "linked"));
});

afterEach(() => cleanupTmpDir(base));

describe("realhome-linked-gitdir", () => {
  it("grants exactly the worktree's gitdir and the common dir for a validated linked worktree", () => {
    expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: true, gitdir: expect.any(String), common: expect.any(String) });
    expect(linkedWorktreeGitReads([worktree]).map(key)).toEqual([gitdir, common].map(key));
  });

  it("adds nothing when the common dir already lies under an approved root", () => {
    expect(linkedWorktreeGitReads([worktree, main])).toEqual([]);
  });

  it("denies a forged gitfile that names an arbitrary directory", () => {
    const fakeSsh = join(base, "fake-ssh");
    mkdirSync(fakeSsh);
    writeFileSync(join(fakeSsh, "id_ed25519"), "not a key\n");
    forgeGitfile(`gitdir: ${fakeSsh}\n`);
    expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "not-worktree-gitdir" });
    expect(linkedWorktreeGitReads([worktree])).toEqual([]);
  });

  it("denies a gitdir whose backlink names another worktree", () => {
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, ".git"), `gitdir: ${gitdir}\n`);
    writeFileSync(join(gitdir, "gitdir"), `${join(elsewhere, ".git")}\n`);
    expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "backlink-mismatch" });
    expect(linkedWorktreeGitReads([worktree])).toEqual([]);
  });

  it("denies a commondir that resolves anywhere but the gitdir's own common dir", () => {
    const other = join(base, "other-common");
    mkdirSync(other);
    writeFileSync(join(gitdir, "commondir"), `${other}\n`);
    expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "commondir-mismatch" });
    expect(linkedWorktreeGitReads([worktree])).toEqual([]);
  });

  it("denies a chain that passes through a junction or symbolic link", () => {
    const link = join(base, "link-to-common");
    symlinkSync(common, link, process.platform === "win32" ? "junction" : "dir");
    forgeGitfile(`gitdir: ${join(link, "worktrees", "linked")}\n`);
    expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "link-in-chain" });
    expect(linkedWorktreeGitReads([worktree])).toEqual([]);
  });

  it.runIf(process.platform === "win32")("denies a gitfile that names a UNC share", () => {
    forgeGitfile("gitdir: \\\\server\\share\\repo\\.git\\worktrees\\linked\n");
    expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "device-path" });
  });
});
