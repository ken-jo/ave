import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import * as policyHome from "../../shared/policy-home.js";
import { getBuiltinShellReadPolicy, initializeOsSandbox, resetOsSandbox } from "../os-sandbox.js";
import { linkedWorktreeGitReads, linkedWorktreeGitWrites, validateLinkedWorktreeGitdir } from "../linked-worktree-gitdir.js";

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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  return cleanupTmpDir(base);
});

// A complete worktree chain whose common dir is `dir`, which the linked worktree's gitfile then names.
function forgeChainUnder(dir: string): void {
  const forged = join(dir, "worktrees", "linked");
  mkdirSync(forged, { recursive: true });
  writeFileSync(join(forged, "gitdir"), `${join(worktree, ".git")}\n`);
  writeFileSync(join(forged, "commondir"), "../..\n");
  forgeGitfile(`gitdir: ${forged}\n`);
}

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

  it("grants nothing for a plain repository, whose .git is a directory", () => {
    expect(validateLinkedWorktreeGitdir(main)).toEqual({ ok: false, reason: "no-gitfile" });
    expect(linkedWorktreeGitReads([main])).toEqual([]);
  });

  it("denies a common dir that is not a git directory", () => {
    forgeChainUnder(join(base, "not-git"));
    expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "common-not-git" });
    expect(linkedWorktreeGitReads([worktree])).toEqual([]);
  });

  it.each(["objects", "refs"])("denies a common dir whose %s directory is a junction or symbolic link", (linked) => {
    const shaped = join(base, "shaped");
    forgeChainUnder(shaped);
    writeFileSync(join(shaped, "HEAD"), "ref: refs/heads/main\n");
    const target = join(base, "link-target");
    mkdirSync(target);
    for (const name of ["objects", "refs"]) mkdirSync(join(shaped, name));
    expect(validateLinkedWorktreeGitdir(worktree)).toMatchObject({ ok: true });
    const link = join(shaped, linked);
    rmSync(link, { recursive: true });
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    try {
      expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "common-not-git" });
      expect(linkedWorktreeGitReads([worktree])).toEqual([]);
    } finally {
      unlinkSync(link);
    }
  });

  it("denies the account's profile as the common dir, even shaped like a git directory", () => {
    const profile = join(base, "profile");
    forgeChainUnder(profile);
    writeFileSync(join(profile, "HEAD"), "ref: refs/heads/main\n");
    for (const name of ["objects", "refs"]) mkdirSync(join(profile, name));
    vi.stubEnv("USERPROFILE", profile);
    vi.stubEnv("HOME", profile);
    expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "common-too-broad" });
    expect(linkedWorktreeGitReads([worktree])).toEqual([]);
  });

  it.each([
    ["named directly", false],
    ["spelled through a junction or symbolic link", true],
  ])("denies a policy home anchor other than the OS home as the common dir, %s", (_spelling, viaLink) => {
    const profile = join(base, "anchor-home");
    forgeChainUnder(profile);
    writeFileSync(join(profile, "HEAD"), "ref: refs/heads/main\n");
    for (const name of ["objects", "refs"]) mkdirSync(join(profile, name));
    expect(validateLinkedWorktreeGitdir(worktree)).toMatchObject({ ok: true });
    const link = join(base, "anchor-link");
    if (viaLink) symlinkSync(profile, link, process.platform === "win32" ? "junction" : "dir");
    try {
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([viaLink ? link : profile]);
      expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "common-too-broad" });
      expect(linkedWorktreeGitReads([worktree])).toEqual([]);
    } finally {
      if (viaLink) unlinkSync(link);
    }
  });

  it("leaves a user's read deny over the common dir standing against the linked grant", async () => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    vi.stubEnv("AVE_HOME", join(base, "ave-home"));
    // A fixture home holding a credential file the default deny list names, so its targets stay out of the real home.
    const home = join(base, "home");
    mkdirSync(join(home, ".docker"), { recursive: true });
    writeFileSync(join(home, ".docker", "config.json"), "{}\n");
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("HOME", home);
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([home]);
    await initializeOsSandbox({ allowedDomains: [], denyRead: [common], windows: { externalConfinement: true } }, async () => false);
    try {
      const reads = linkedWorktreeGitReads([worktree]);
      expect(reads.map(key)).toEqual([gitdir, common].map(key));
      const within = (path: string, root: string): boolean => {
        const rest = relative(key(root), key(path));
        return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
      };
      const reaches = (grant: string): boolean => within(grant, common) || within(common, grant);
      const { allowRead } = getBuiltinShellReadPolicy([worktree, ...reads], undefined);
      expect(allowRead.map(key)).toContain(key(worktree));
      expect(allowRead.filter(reaches)).toEqual([]);
    } finally {
      await resetOsSandbox();
    }
  });

  it("names the folders a commit writes, and nothing when one of them may not be opened", () => {
    const names = ["objects", "refs/heads", "logs/refs/heads"].map(name => join(common, name));
    const writes = linkedWorktreeGitWrites([worktree], () => true);
    expect(writes?.paths.map(key)).toEqual([gitdir, ...names].map(key));
    expect(() => writes?.verify()).not.toThrow();
    expect(linkedWorktreeGitWrites([base], () => true)).toBeUndefined();
    expect(linkedWorktreeGitWrites([worktree, base], () => true)).toBeUndefined();
    for (const closed of [gitdir, ...names]) expect(linkedWorktreeGitWrites([worktree], path => key(path) !== key(closed))).toBeUndefined();
  });

  it("refuses the start when a side stopped naming the other, or a folder is another one than before", () => {
    const check = () => {
      const writes = linkedWorktreeGitWrites([worktree], () => true);
      if (writes === undefined) throw new Error("The fixture was not admitted");
      return () => writes.verify();
    };
    const replaced = check();
    renameSync(join(common, "refs", "heads"), join(base, "heads"));
    mkdirSync(join(common, "refs", "heads"));
    expect(replaced).toThrow(/changed before the command started/u);
    const renamed = check();
    writeFileSync(join(gitdir, "gitdir"), `${join(base, "elsewhere", ".git")}\n`);
    expect(renamed).toThrow(/changed before the command started/u);
  });

  it.runIf(process.platform === "win32")("denies a gitfile that names a UNC share", () => {
    forgeGitfile("gitdir: \\\\server\\share\\repo\\.git\\worktrees\\linked\n");
    expect(validateLinkedWorktreeGitdir(worktree)).toEqual({ ok: false, reason: "device-path" });
  });
});
