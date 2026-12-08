import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs";
import { canReadVerifiedShellPaths } from "../../tools/shell-path-policy.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { stabilizeFixtureAncestorStats } from "../../__tests__/support/fixture-ancestor-stats.js";
import { execFile, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hostFilesystemPath } from "../../__tests__/support/host-filesystem-path.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { configureHostResources } from "../../main/host-resources.js";
import { resolveWindowsPathKindHelper } from "../../main/windows-path-kind-launcher.js";
import { WINDOWS_VERIFIED_BASH_INSTALLATIONS, WINDOWS_VERIFIED_GIT_INSTALLATIONS } from "../../shared/host-git-executable.js";
import { isSupportedGitVersion } from "../rules/git-readonly-argv.js";
import { inspectGitRepositoryAsync } from "../rules/git-repository-inspection-client.js";
import { provenWindowsInstallation } from "../rules/windows-installation-proof-client.js";
import { inspectVerifiedReadInputs } from "../rules/verified-read-inputs.js";
import { completeVerifiedShellRepositoryProbe, holdVerifiedShellInputs, prepareVerifiedShellCommand, verifiedShellEnvironment, verifiedShellExecution, verifiedShellLaunchRefusal, verifiedShellResultRefusal } from "../verified-shell-command.js";

// The DACL walk and its worker are covered by windows-installation-proof-client.test.ts; here the proof answers ready
// for the real install so the owned recipe runs against the real Git for Windows.
vi.mock("../rules/windows-installation-proof-client.js", () => ({
  provenWindowsInstallation: vi.fn(async (candidates: readonly { executable: string }[]) => {
    const candidate = candidates[0];
    return candidate === undefined ? null : Object.freeze({ executable: candidate.executable, proof: `test#${candidate.executable}`,
      stillCurrent: () => true, revalidate: async () => true, assertStillValid: () => undefined });
  }),
}));
vi.mock("node:child_process", { spy: true });
vi.mock("node:fs", { spy: true });
vi.mock("../rules/verified-read-inputs.js", { spy: true });
vi.mock("../rules/git-repository-inspection-client.js", () => import("../../__tests__/support/in-process-repository-inspection.js").then((support) => support.inProcessRepositoryInspectionModule()));
withSourceHostResources();

const GIT = WINDOWS_VERIFIED_GIT_INSTALLATIONS[0]?.executable ?? "";
const BASH = WINDOWS_VERIFIED_BASH_INSTALLATIONS[0]?.executable ?? "";
const ENGINE = process.platform === "win32" && existsSync(GIT) && existsSync(BASH)
  ? spawnSync(GIT, ["--version"], { encoding: "utf8" }).stdout : "";
const PROVEN_ENGINE = isSupportedGitVersion(ENGINE, "win32");
const READS = [
  "git log", "git log --oneline -n 1", "git show --no-patch HEAD", "git show HEAD~1",
  "git diff 'HEAD~1' HEAD --name-status", "git diff --stat HEAD~1 HEAD", "git status", "git status --porcelain",
] as const;

let root: string;
let repo: string;
let canaries: string;
let hostileBase: Record<string, string>;

function canary(name: string): string {
  const script = join(root, "bin", name);
  writeFileSync(script, `#!/bin/sh\necho hit > '${hostFilesystemPath(join(canaries, name))}'\n`);
  return hostFilesystemPath(script);
}
function fixtureGit(args: readonly string[], env: Record<string, string> = {}): string {
  const result = spawnSync(GIT, args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: join(root, "home"), ...env } });
  if (result.status !== 0) throw new Error(`fixture git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}
const fired = () => readdirSync(canaries).sort();

beforeAll(() => {
  configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
  if (process.platform === "win32") resolveWindowsPathKindHelper();
});

beforeEach(({ skip }) => {
  if (!PROVEN_ENGINE) return skip(`Git for Windows at ${GIT} is absent or outside the proven release line (${JSON.stringify(ENGINE)})`);
  root = realpathSync(mkdtempSync(join(tmpdir(), "windows-git-route-")));
  // Other workers' temp churn must not change the shared ancestors the repository proof pins.
  stabilizeFixtureAncestorStats(root);
  repo = join(root, "repo");
  canaries = join(root, "canaries");
  for (const directory of [repo, canaries, join(root, "bin"), join(root, "hooks"), join(root, "home", ".config", "git")]) mkdirSync(directory, { recursive: true });
  fixtureGit(["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, "b.bin"), "two\n");
  writeFileSync(join(repo, ".gitattributes"), "*.bin diff=evil\n");
  fixtureGit(["add", "."]);
  fixtureGit(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "first"]);
  // A signed commit, so a signature check would start gpg.program.
  const tree = fixtureGit(["rev-parse", "HEAD^{tree}"]).trim();
  const parent = fixtureGit(["rev-parse", "HEAD"]).trim();
  const signed = spawnSync(GIT, ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    input: `tree ${tree}\nparent ${parent}\nauthor t <t@example.com> 1700000000 +0000\ncommitter t <t@example.com> 1700000000 +0000\n` +
      "gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEEAAAA\n -----END PGP SIGNATURE-----\n\nsigned commit\n" }).stdout.trim();
  fixtureGit(["update-ref", "refs/heads/main", signed]);
  writeFileSync(join(repo, "b.bin"), "two\nchanged\n");
  fixtureGit(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-am", "second"]);
  writeFileSync(join(repo, "a.txt"), "dirty\n");
  // Every executing repository setting points at a canary.
  for (const [key, value] of Object.entries({
    "core.fsmonitor": canary("fsmonitor"), "core.pager": canary("pager"), "pager.log": canary("pager-log"), "pager.status": canary("pager-status"),
    "diff.external": canary("external-diff"), "diff.evil.textconv": canary("textconv"), "gpg.program": canary("gpg"),
    "log.showSignature": "true", "core.hooksPath": hostFilesystemPath(join(root, "hooks")), "core.untrackedCache": "true",
  })) fixtureGit(["config", key, value]);
  for (const hook of ["post-index-change", "reference-transaction", "post-checkout", "pre-auto-gc"]) {
    writeFileSync(join(root, "hooks", hook), `#!/bin/sh\necho hit > '${hostFilesystemPath(join(canaries, `hook-${hook}`))}'\n`);
  }
  // Global, XDG and system configuration the host environment would point at.
  writeFileSync(join(root, "home", ".gitconfig"), `[core]\n\tpager = ${canary("global-pager")}\n[probe]\n\tglobal = yes\n`);
  writeFileSync(join(root, "home", ".config", "git", "config"), `[core]\n\tfsmonitor = ${canary("xdg-fsmonitor")}\n[probe]\n\txdg = yes\n`);
  writeFileSync(join(root, "system.gitconfig"), `[core]\n\tfsmonitor = ${canary("system-fsmonitor")}\n[probe]\n\tsystem = yes\n`);
  hostileBase = {
    ...process.env as Record<string, string>, HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "home", ".config"),
    GIT_CONFIG_SYSTEM: join(root, "system.gitconfig"), PAGER: canary("env-pager"), GIT_PAGER: canary("env-git-pager"), GIT_EXTERNAL_DIFF: canary("env-external-diff"),
    BASH_ENV: canary("bash-env"), ENV: canary("sh-env"), MSYS: "", MSYS_NO_PATHCONV: "0",
  };
});

afterEach(async () => {
  if (vi.isMockFunction(nodeFs.lstatSync)) vi.mocked(nodeFs.lstatSync).mockRestore();
  if (root !== undefined) await cleanupTmpDir(root);
});

async function launch(command: string): Promise<{ stdout: string; stderr: string; status: number | null; bash: string; args: readonly string[]; env: Record<string, string> }> {
  const identity = { command, dialect: "bash" as const, cwd: repo };
  const handle = await prepareVerifiedShellCommand(identity, undefined, undefined, { approvedRoots: [root], canRead: () => true });
  if (handle === undefined) throw new Error(`no verified plan for ${command}`);
  if (await completeVerifiedShellRepositoryProbe(handle, () => true) === false) throw new Error(`repository probe refused ${command}`);
  const execution = verifiedShellExecution(handle, identity);
  if (execution?.bashExecutable === undefined) throw new Error(`no verified Git Bash for ${command}`);
  const env = verifiedShellEnvironment(handle, identity, hostileBase);
  const args = ["--noprofile", "--norc", "-c", execution.command];
  const result = spawnSync(execution.bashExecutable, args, { cwd: repo, encoding: "utf8", env });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status, bash: execution.bashExecutable, args, env };
}

describe.runIf(process.platform === "win32")("Windows verified git read on the real Git for Windows", () => {
  it("refuses a cold version launch after a dependency changes and probes again after a fresh walk", async () => {
    const dependency = join(root, "bash-dependency.dll");
    writeFileSync(dependency, "original");
    let walk = 1;
    let snapshot = "original";
    let retired = false;
    const lookup = vi.mocked(provenWindowsInstallation);
    const defaultLookup = lookup.getMockImplementation();
    const inspect = vi.mocked(inspectGitRepositoryAsync);
    const defaultInspect = inspect.getMockImplementation();
    if (!defaultLookup || !defaultInspect) throw new Error("Missing installation or repository fixture");
    inspect.mockImplementationOnce(async (cwd) => {
      writeFileSync(dependency, "changed after proof lookup");
      return defaultInspect(cwd);
    });
    const versionLaunches = vi.mocked(execFile);
    versionLaunches.mockClear();
    const identity = { command: "git status", dialect: "bash" as const, cwd: repo };
    const prepare = () => prepareVerifiedShellCommand(identity, undefined, undefined, { approvedRoots: [root], canRead: () => true });

    await lookup.withImplementation(async (candidates) => {
      const image = await defaultLookup(candidates);
      if (image?.executable !== BASH) return image;
      const contents = readFileSync(dependency, "utf8");
      if (retired || contents !== snapshot) {
        walk++;
        snapshot = contents;
        retired = false;
        return null;
      }
      const proofWalk = walk;
      return { ...image, proof: `bash-dependency#${proofWalk}`,
        stillCurrent: () => walk === proofWalk && !retired,
        revalidate: async () => {
          retired = readFileSync(dependency, "utf8") !== contents;
          return !retired;
        },
      };
    }, async () => {
      const stale = await prepare();
      expect(versionLaunches).not.toHaveBeenCalled();
      expect(stale).toBeUndefined();
      expect(await prepare()).toBeUndefined();
      expect(walk).toBe(2);
      expect(versionLaunches).not.toHaveBeenCalled();

      expect(await prepare()).toBeDefined();
      expect(versionLaunches).toHaveBeenCalledExactlyOnceWith(BASH,
        ["--noprofile", "--norc", "-c", `'${GIT}' '--version'`],
        expect.objectContaining({ env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C", MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" } }),
        expect.any(Function));
      expect(await prepare()).toBeDefined();
      expect(versionLaunches).toHaveBeenCalledTimes(1);

      writeFileSync(dependency, "changed after version verdict");
      expect(await prepare()).toBeUndefined();
      expect(walk).toBe(3);
      expect(await prepare()).toBeDefined();
      expect(versionLaunches).toHaveBeenCalledTimes(2);
    });
  });

  it("opens no files below a linked common directory denied by the host policy", async () => {
    const checkout = join(root, "linked");
    fixtureGit(["worktree", "add", "--detach", checkout]);
    const common = join(repo, ".git");
    vi.mocked(nodeFs.openSync).mockClear();
    const result = await prepareVerifiedShellCommand({ command: "git log -n 3", dialect: "bash", cwd: checkout },
      undefined, undefined, { approvedRoots: [root], canRead: paths => paths.every(({ physical }) => physical === checkout || physical.startsWith(checkout + sep)) });
    expect(result).toBeUndefined();
    const opened = vi.mocked(nodeFs.openSync).mock.calls.map(([path]) => String(path)).filter(path => path.startsWith(common + sep));
    expect(opened).toEqual([]);
  });

  it("requires an approved common directory even with the read fence off", async () => {
    const checkout = join(root, "linked");
    fixtureGit(["worktree", "add", "--detach", checkout]);
    const common = join(repo, ".git");
    const identity = { command: "git log -n 3", dialect: "bash" as const, cwd: checkout };
    const prepare = (extraRoots: readonly string[]) => prepareVerifiedShellCommand(identity, undefined, undefined, {
      approvedRoots: [checkout, ...extraRoots],
      canRead: paths => canReadVerifiedShellPaths(paths, checkout, extraRoots, false),
    });
    expect(canReadVerifiedShellPaths([{ lexical: common, physical: common }], checkout, [], false)).toBe(true);
    const opened = vi.mocked(nodeFs.openSync);
    opened.mockClear();
    const unapproved = await prepare([]);
    expect(opened.mock.calls.map(([path]) => String(path)).filter(path => path.startsWith(common + sep))).toEqual([]);
    expect(unapproved).toBeUndefined();
    expect(await prepare([repo])).toBeDefined();
  });

  it("refuses a hard-linked registration pointer before reading its handle", async () => {
    const checkout = join(root, "linked");
    fixtureGit(["worktree", "add", "--detach", checkout]);
    const backlink = join(repo, ".git", "worktrees", "linked", "gitdir");
    linkSync(backlink, join(root, "shared-backlink"));
    const opened = vi.mocked(nodeFs.openSync);
    const closed = vi.mocked(nodeFs.closeSync);
    const read = vi.mocked(nodeFs.readSync);
    opened.mockClear();
    closed.mockClear();
    read.mockClear();
    expect(await prepareVerifiedShellCommand({ command: "git log -n 3", dialect: "bash", cwd: checkout },
      undefined, undefined, { approvedRoots: [root], canRead: () => true })).toBeUndefined();
    const index = opened.mock.calls.findIndex(([path]) => path === backlink);
    expect(index).toBeGreaterThanOrEqual(0);
    const fd = opened.mock.results[index]?.value;
    const openOrder = opened.mock.invocationCallOrder[index];
    if (openOrder === undefined) throw new Error("Missing registration pointer open");
    const closeOrder = closed.mock.invocationCallOrder.find((order, i) => order > openOrder && closed.mock.calls[i]?.[0] === fd);
    if (closeOrder === undefined) throw new Error("Missing registration pointer close");
    expect(read.mock.invocationCallOrder.some((order, i) =>
      order > openOrder && order < closeOrder && read.mock.calls[i]?.[0] === fd)).toBe(false);
  });

  it("does not open a denied ref first seen after the common policy walk", async () => {
    const checkout = join(root, "linked");
    fixtureGit(["worktree", "add", "--detach", checkout]);
    const common = join(repo, ".git");
    const denied = join(common, "refs", "heads", "unapproved-fixture");
    const inspect = await vi.importActual<typeof import("../rules/verified-read-inputs.js")>("../rules/verified-read-inputs.js");
    await vi.mocked(inspectVerifiedReadInputs).withImplementation(async (...args) => {
      const proof = await inspect.inspectVerifiedReadInputs(...args);
      if (args[0] === common && proof) writeFileSync(denied, `${"0".repeat(40)}\n`);
      return proof;
    }, async () => {
      vi.mocked(nodeFs.openSync).mockClear();
      const result = await prepareVerifiedShellCommand({ command: "git log -n 3", dialect: "bash", cwd: checkout },
        undefined, undefined, { approvedRoots: [root], canRead: paths => paths.every(({ physical }) => physical !== denied) });
      expect(existsSync(denied)).toBe(true);
      expect(vi.mocked(nodeFs.openSync).mock.calls.some(([path]) => path === denied)).toBe(false);
      expect(result).toBeUndefined();
    });
  });

  it.each(["ordinary", "linked"])("rechecks %s metadata after installation validation and before repository access", async (layout) => {
    const checkout = layout === "ordinary" ? repo : join(root, "linked");
    if (layout === "linked") fixtureGit(["-c", "core.untrackedCache=false", "-c", "core.fsmonitor=false", "worktree", "add", "--detach", checkout]);
    const config = join(repo, ".git", "config");
    const original = readFileSync(config, "utf8");
    const changeConfig = () => writeFileSync(config, `${original}\n[branch "fixture"]\n`);
    const lookup = vi.mocked(provenWindowsInstallation);
    const installation = lookup.getMockImplementation();
    if (!installation) throw new Error("Missing installation fixture");
    let changeAtRevalidation = false;
    await lookup.withImplementation(async candidates => {
      const image = await installation(candidates);
      return image?.executable === BASH ? { ...image, revalidate: async () => {
        if (changeAtRevalidation) changeConfig();
        return true;
      } } : image;
    }, async () => {
      const hostRead = { approvedRoots: [root], canRead: () => true };
      const log = { command: "git log -n 3", dialect: "bash" as const, cwd: checkout };
      const status = { ...log, command: "git status" };
      const logHandle = await prepareVerifiedShellCommand(log, undefined, undefined, hostRead);
      const statusHandle = await prepareVerifiedShellCommand(status, undefined, undefined, hostRead);
      expect(logHandle).toBeDefined();
      expect(statusHandle).toBeDefined();
      expect(await verifiedShellLaunchRefusal(logHandle, log)).toBeUndefined();
      if (layout === "linked") {
        const common = dirname(config);
        const admin = join(common, "worktrees", "linked");
        const hold = await holdVerifiedShellInputs(logHandle, log);
        expect(hold?.isHeld()).toBe(true);
        try {
          expect(() => renameSync(admin, `${admin}-moved`)).toThrow();
          expect(() => renameSync(common, `${common}-moved`)).toThrow();
        } finally {
          await hold?.release();
        }
      }

      changeAtRevalidation = true;
      vi.mocked(spawn).mockClear();
      // Mutate during the probe's own launch validation. No repository-aware Git child starts.
      expect(await completeVerifiedShellRepositoryProbe(statusHandle, () => true)).toBe(false);
      expect(spawn).not.toHaveBeenCalledWith(BASH, expect.anything(), expect.anything());
      expect(await verifiedShellResultRefusal(logHandle, log)).toMatch(/repository metadata changed/);

      writeFileSync(config, original);
      changeAtRevalidation = false;
      const fresh = await prepareVerifiedShellCommand(log, undefined, undefined, hostRead);
      expect(fresh).toBeDefined();
      changeAtRevalidation = true;
      expect(await verifiedShellLaunchRefusal(fresh, log)).toMatch(/repository metadata changed/);
    });
  });

  it("arms every canary for native Git under the same configuration", () => {
    const env = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "home", ".config") };
    fixtureGit(["log", "-2"], env);
    fixtureGit(["status"], env);
    fixtureGit(["log", "-p", "-1", "--no-show-signature"], env);
    fixtureGit(["diff", "HEAD~1", "HEAD"], env);
    expect(fired()).toEqual(expect.arrayContaining(["external-diff", "fsmonitor", "gpg", "hook-post-index-change", "textconv"]));
  });

  it.each(READS)("runs %s through the proven Git Bash with only owned settings, and no canary fires", async (command) => {
    const run = await launch(command);
    expect(run.status, run.stderr).toBe(0);
    expect(run.bash).toBe(BASH);
    const reserved = join(dirname(GIT), ".ave-readonly-hooks");
    expect(existsSync(reserved)).toBe(false);
    expect(run.args[3]).toContain(`'${GIT}'`);
    expect(run.args[3]).toContain(`'core.hooksPath=${reserved}'`);
    expect(run.args[3]).not.toContain("core.hooksPath=/dev/null");
    // The host environment is not inherited: only the owned variables reach Git Bash.
    expect(Object.keys(run.env).filter(key => !key.startsWith("GIT_")).sort()).toEqual(["LANG", "LC_ALL", "MSYS2_ARG_CONV_EXCL", "MSYS_NO_PATHCONV", "PATH"]);
    expect(run.env).toMatchObject({ PATH: "/usr/bin:/bin", MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_PAGER: "" });
    if (command === "git log") expect(run.stdout).toContain("signed commit");
    if (command.endsWith("--name-status")) expect(run.stdout).toBe("M\tb.bin\n");
    if (command === "git diff --stat HEAD~1 HEAD") expect(run.stdout).toContain("1 file changed");
    if (command === "git show HEAD~1") expect(run.stdout).toContain("signed commit");
    expect(fired()).toEqual([]);
  });

  it("reads configuration only from the repository under the owned recipe", async () => {
    const run = await launch("git log --oneline -n 1");
    expect(run.status, run.stderr).toBe(0);
    // Same image, owned argv and environment, asking Git where its settings come from.
    const origins = spawnSync(BASH, ["--noprofile", "--norc", "-c", `'${GIT}' --git-dir='${hostFilesystemPath(join(repo, ".git"))}' config list --show-origin --null`],
      { cwd: repo, encoding: "utf8", env: run.env }).stdout.split("\0").filter((_, index) => index % 2 === 0)
      .filter(Boolean).map(origin => origin.replaceAll("\\", "/"));
    expect(new Set(origins)).toEqual(new Set([`file:${hostFilesystemPath(join(repo, ".git", "config"))}`]));
    expect(fired()).toEqual([]);
  });
});
