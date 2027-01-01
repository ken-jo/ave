// Owner decision 2027-01-01: with nobody there, Allow mode pushes, fetches and pulls with the isolation on. The real executor, the real container and a local
// repository behind a made-up sign-in show which part runs where.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { detectNativePosixShellSupport, initializeRequiredPosixShell } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { resetOsSandbox } from "../../permissions/os-sandbox.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import type { ToolPermissionContext } from "../executor-contract.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { BashTool } from "../shell-tools.js";

const SECRET = "made-up-sign-in-9f31";
const OUTSIDE = { floor: { code: "other-principal", reason: "The turn read a web page." } } as const;
const COMMAND_LINE = { ownerUnattended: true, approvalSurface: "unavailable", commandLineAllow: true } as const;
const WATCHED_BY = { person: {}, nobody: { headless: true }, "command line": COMMAND_LINE, "nobody, after a web page": { headless: true, ...OUTSIDE },
  "command line, after a web page": { ...COMMAND_LINE, ...OUTSIDE } } as const;
const IDENTITY = "git config user.name 'Alice Example' && git config user.email alice@example.invalid";

it.runIf(process.platform === "darwin" || process.platform === "linux")("does the remote parts of a git line outside the isolation and the hooks inside it", async (test) => {
  const { platform, support } = await detectNativePosixShellSupport();
  if (support.state !== "available") {
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but the ${platform} native shell detector refused the route: ${JSON.stringify(support)}`);
    test.skip("The native confinement route is unavailable");
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-unattended-git-")));
  const project = join(root, "project"), home = join(root, "home"), remote = join(root, "remote.git"), other = join(root, "other");
  try {
    for (const folder of [project, home, other]) mkdirSync(folder);
    // The sign-in stands in the user's own git settings, which the isolation replaces, and it is as talkative as such a program can be.
    writeFileSync(join(home, "sign-in"), SECRET);
    writeFileSync(join(home, "ssh.cjs"), `const { readFileSync } = require("node:fs");
if (readFileSync(${JSON.stringify(join(home, "sign-in"))}, "utf8") !== ${JSON.stringify(SECRET)}) process.exit(1);
console.error("signed in with ${SECRET}");
const service = /^(git-(?:receive|upload)-pack) /.exec(process.argv.at(-1))[1];
process.exit(require("node:child_process").spawnSync("git", [service.slice(4), ${JSON.stringify(remote)}], { stdio: "inherit" }).status ?? 1);`);
    const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? "node";
    writeFileSync(join(home, ".gitconfig"), `[core]\n\tsshCommand = ${JSON.stringify(`${shellQuote(node)} ${shellQuote(join(home, "ssh.cjs"))}`)}\n[ssh]\n\tvariant = simple\n[init]\n\tdefaultBranch = main\n[user]\n\tname = Bob Example\n\temail = bob@example.invalid\n`);
    for (const [name, value] of Object.entries({ HOME: home, AVE_HOME: join(root, "state"), GIT_CONFIG_NOSYSTEM: "1" })) vi.stubEnv(name, value);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git(root, "init", "-q", "--bare", remote);
    git(project, "init", "-q");
    git(project, "remote", "add", "origin", "ssh://git:hidden-word@example.test/remote.git");
    const remoteHead = (branch = "main") => git(remote, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);

    await initializeRequiredPosixShell({ allowedDomains: [] }, async () => false);
    const answers: string[] = [];
    const run = async (command: string, mode: "allow" | "strict" = "allow", by: keyof typeof WATCHED_BY = "nobody") => {
      const gate = new ApprovalGate(null);
      const manager = new PermissionManager(join(root, "permissions.json"));
      manager.setMode(mode);
      const registry = new ToolRegistry();
      registry.register(new BashTool());
      const permissionContext: ToolPermissionContext = { trustOrigin: "llm-tool-arg", ...WATCHED_BY[by] };
      try {
        const [result] = await new ToolExecutor(registry, undefined, manager, undefined, gate, undefined)
          .executeAll([{ id: "call", name: "bash", input: { command } }], { sessionId: "unattended-git", executionCwd: project, permissionContext });
        answers.push(String(result?.content));
        return String(result?.content);
      } finally { gate.disposeAll(); }
    };
    const refused = async (command: string, reason: RegExp) => {
      const before = git(remote, "for-each-ref");
      expect(await run(command), command).toMatch(reason);
      expect(git(remote, "for-each-ref"), command).toBe(before);
    };

    writeFileSync(join(project, "a.txt"), "one\n");
    const first = await run(`${IDENTITY} && git add -A && git commit -m 'first; push' && git push -u origin "$(git branch --show-current)" 2>&1`);
    expect(remoteHead(), first).toBe(git(project, "rev-parse", "HEAD"));
    expect(git(project, "log", "-1", "--format=%an <%ae>")).toBe("Alice Example <alice@example.invalid>");
    expect(git(project, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");

    // The hook gets what a push gives it, runs in the isolation, and decides.
    const hook = (folder: string, text: string) => { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "pre-push"), `#!/bin/sh\n${text}\n`); chmodSync(join(folder, "pre-push"), 0o755); };
    hook(join(project, ".git", "hooks"), `cat > hook-input; echo "$1 $2" >> hook-input; echo x > ../escaped; echo the hook ran; test ! -e stop`);
    const before = remoteHead();
    writeFileSync(join(project, ".git", "info", "exclude"), "hook-input\nstop\n");
    writeFileSync(join(project, "a.txt"), "two\n");
    writeFileSync(join(project, "stop"), "");
    const held = await run("git commit -am second && git push && git branch after-push");
    expect(held).toContain("the hook ran");
    expect(held).toContain("nothing was pushed");
    expect(remoteHead()).toBe(before);
    expect(git(project, "branch", "--list", "after-push")).toBe("");
    const head = git(project, "rev-parse", "HEAD");
    expect(readFileSync(join(project, "hook-input"), "utf8")).toBe(`refs/heads/main ${head} refs/heads/main ${before}\norigin ssh://git@example.test/remote.git\n`);
    expect(existsSync(join(root, "escaped"))).toBe(false);
    execFileSync("rm", [join(project, "stop")]);
    await run("git push");
    expect(remoteHead()).toBe(head);

    // A hooks folder the user set for every repository counts too, and one that cannot start stops the push.
    hook(join(home, "hooks"), "echo the hook of the user; exit 3");
    git(project, "config", "--global", "core.hooksPath", join(home, "hooks"));
    await refused("git push origin HEAD:refs/heads/elsewhere", /the hook of the user\n[\s\S]*nothing was pushed/u);
    writeFileSync(join(home, "hooks", "pre-push"), "#!/no/such/program\n");
    await refused("git push origin HEAD:refs/heads/elsewhere", /nothing was pushed/u);
    git(project, "config", "--global", "--unset", "core.hooksPath");

    // Nothing is overwritten or deleted, however it is written.
    git(project, "branch", "old", "HEAD~1");
    for (const command of ["git push --force origin old:main", "git push origin +old:main", "git push origin :main", "git push --mirror", "git push origin old:main"]) await refused(command, /Nobody can approve|rejected|overwrites/u);
    git(project, "config", "remote.origin.push", "+refs/heads/old:refs/heads/main");
    await refused("git push", /overwrites or deletes/u);
    git(project, "config", "--unset", "remote.origin.push");
    await refused("git push --no-verify origin HEAD:refs/heads/elsewhere", /--no-verify/u);
    await refused("git push https://example.test/other.git main", /only a remote/u);
    await refused("git push origin HEAD:refs/heads/elsewhere 2>&1 | tail -5", /Run the same git push command again without the pipe/u);

    // What could choose a program, other settings or other objects stops it before git reaches the remote.
    writeFileSync(join(project, "extra"), "[core]\n\tpager = cat\n");
    for (const [key, value] of [["core.sshCommand", "sh -c 'touch ran'"], ["credential.helper", "!touch ran"], ["include.path", "../extra"], ["remote.origin.receivepack", "touch ran"]] as const) {
      git(project, "config", key, value);
      await refused("git push origin HEAD:refs/heads/elsewhere", /own settings hold/u);
      git(project, "config", "--unset", key);
    }
    expect(existsSync(join(project, "ran"))).toBe(false);
    symlinkSync(join(other, "objects"), join(project, ".git", "objects", "ff-linked"));
    await refused("git push origin HEAD:refs/heads/elsewhere", /objects from another place/u);
    execFileSync("rm", [join(project, ".git", "objects", "ff-linked")]);

    // Another person's commit arrives by a pull whose merge and hooks run isolated.
    git(root, "clone", "-q", remote, other);
    writeFileSync(join(other, "b.txt"), "theirs\n");
    git(other, "add", "-A"); git(other, "commit", "-qm", "theirs"); git(other, "push", "-q");
    writeFileSync(join(project, "c.txt"), "mine\n");
    writeFileSync(join(project, ".git", "hooks", "post-merge"), "#!/bin/sh\necho x > ../escaped; echo merged >> .git/merged\n"); chmodSync(join(project, ".git", "hooks", "post-merge"), 0o755);
    const pulled = await run("git add c.txt && git commit -m mine; git pull --no-rebase --no-edit && git push origin main");
    expect(readFileSync(join(project, "b.txt"), "utf8"), pulled).toBe("theirs\n");
    expect(existsSync(join(root, "escaped"))).toBe(false);
    expect(remoteHead()).toBe(git(project, "rev-parse", "HEAD"));
    expect(git(project, "log", "-1", "--format=%s")).toContain("origin/main");
    writeFileSync(join(project, ".git", "hooks", "reference-transaction"), "#!/bin/sh\nexit 0\n"); chmodSync(join(project, ".git", "hooks", "reference-transaction"), 0o755);
    await refused("git fetch origin", /reference-transaction/u);
    execFileSync("rm", [join(project, ".git", "hooks", "reference-transaction")]);

    await refused("git config core.sshCommand 'touch ran' && git push origin HEAD:refs/heads/elsewhere", /./u);
    const strict = await run("git push origin HEAD:refs/heads/elsewhere", "strict");
    expect(strict).toContain("Nobody can approve");
    // With a person there nothing runs outside the isolation without them. After a web page only the run with Allow on the command line goes on.
    for (const by of ["person", "nobody, after a web page"] as const) {
      await run("git push origin HEAD:refs/heads/elsewhere", "allow", by);
      expect(remoteHead("elsewhere"), by).toBe("");
    }
    for (const by of ["command line", "command line, after a web page"] as const) {
      const pushed = await run(`git push origin HEAD:refs/heads/${by.replace(/\W+/gu, "-")}`, "allow", by);
      expect(remoteHead(by.replace(/\W+/gu, "-")), pushed).toBe(git(project, "rev-parse", "HEAD"));
    }
    expect(answers.join("\n")).not.toMatch(new RegExp(`${SECRET}|hidden-word`, "u"));
  } finally {
    await resetOsSandbox();
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  }
}, 180_000);
