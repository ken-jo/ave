// Owner decision 2027-01-01: with nobody there, Allow mode pushes, fetches and pulls with the isolation on. The real executor, the real container and a local
// repository behind a made-up sign-in show which part runs where.
import { COMMAND_LINE_ALLOW } from "../../__tests__/support/turn-start.js";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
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
const OUTSIDE = { floor: { code: "other-principal", reason: "The turn read a web page and a file." } } as const;
const COMMAND_LINE = { start: COMMAND_LINE_ALLOW, approvalSurface: "unavailable" } as const;
const WATCHED_BY = { person: {}, nobody: { headless: true }, "command line": COMMAND_LINE, "nobody, after outside content": { headless: true, ...OUTSIDE },
  "command line, after outside content": { ...COMMAND_LINE, ...OUTSIDE } } as const;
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
    // Every call is a run of its own, unless the case goes on with the one before.
    let manager = new PermissionManager(join(root, "permissions.json"));
    let nested = false;
    const newRun = async (began?: number) => {
      await new Promise(resolve => setTimeout(resolve, 20));
      manager = new PermissionManager(join(root, "permissions.json"));
      // Only macOS keeps isolated commands from the settings of a repository nested in the project. Elsewhere its address needs a saved rule.
      if (nested && process.platform !== "darwin") await manager.addRulePersist({ pattern: "WebFetch(domain:example.test)", action: "allow" }, { kind: "user" });
      manager.beginPermissionTurn("unattended-git", began);
    };
    const run = async (command: string, mode: "allow" | "strict" = "allow", by: keyof typeof WATCHED_BY = "nobody", sameRun = false, { session = "unattended-git", signal }: { session?: string; signal?: AbortSignal } = {}) => {
      if (!sameRun) await newRun();
      const gate = new ApprovalGate(null);
      manager.setMode(mode);
      const registry = new ToolRegistry();
      registry.register(new BashTool());
      const permissionContext: ToolPermissionContext = { trustOrigin: "llm-tool-arg", ...WATCHED_BY[by] };
      try {
        const [result] = await new ToolExecutor(registry, undefined, manager, undefined, gate, undefined)
          .executeAll([{ id: "call", name: "bash", input: { command } }], { sessionId: session, executionCwd: project, permissionContext, ...(signal ? { abortSignal: signal } : {}) });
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
    expect(held).toContain("The pre-push hook could not be started or did not pass. Nothing was pushed.");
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
    await refused("git push origin HEAD:refs/heads/elsewhere", /the hook of the user\n[\s\S]*could not be started or did not pass\. Nothing was pushed/u);
    writeFileSync(join(home, "hooks", "pre-push"), "#!/no/such/program\n");
    await refused("git push origin HEAD:refs/heads/elsewhere", /could not be started or did not pass\. Nothing was pushed/u);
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
    // A hook for every change of a ref runs isolated as well, and its word counts.
    writeFileSync(join(project, ".git", "hooks", "reference-transaction"), "#!/bin/sh\necho x > ../escaped; exit 1\n"); chmodSync(join(project, ".git", "hooks", "reference-transaction"), 0o755);
    writeFileSync(join(other, "d.txt"), "theirs\n");
    git(other, "pull", "-q"); git(other, "add", "-A"); git(other, "commit", "-qm", "more"); git(other, "push", "-q");
    await refused("git fetch origin", /could not all be brought into the project/u);
    expect(existsSync(join(root, "escaped"))).toBe(false);
    execFileSync("rm", [join(project, ".git", "hooks", "reference-transaction")]);

    // Links an isolated command planted in `.git` lead no further than that command could write itself.
    const victim = join(home, "victim"), victims = join(home, "victims");
    writeFileSync(victim, "the user's file\n"); mkdirSync(victims);
    await run("git fetch origin");
    git(project, "config", "core.logAllRefUpdates", "true");
    mkdirSync(join(project, ".git", "logs", "refs", "remotes", "origin"), { recursive: true });
    const plants = [[victim, ".git/FETCH_HEAD"], [victim, ".git/logs/refs/remotes/origin/main"], [victims, ".git/refs/remotes/origin"], [victim, ".git/config.ave"], [victim, ".git/config.lock"]] as const;
    for (const [to, at] of plants) {
      writeFileSync(join(project, "plant.cjs"), `const fs = require("node:fs"); fs.rmSync("${at}", { force: true, recursive: true }); fs.symlinkSync(${JSON.stringify(to)}, "${at}");`);
      git(other, "commit", "-q", "--allow-empty", "-m", at); git(other, "push", "-q");
      for (const command of ["node plant.cjs", "git fetch origin", "git push -u origin HEAD:refs/heads/linked", "git config user.name 'Carol Example'"]) await run(command, "allow", "command line");
      expect(readFileSync(victim, "utf8"), `${at}\n${answers.slice(-4).join("\n---\n")}`).toBe("the user's file\n");
      expect(readdirSync(victims), at).toEqual([]);
      execFileSync("rm", ["-rf", join(project, at)]);
    }
    git(project, "fetch", "-q");

    // A shallow repository and a linked working tree push and fetch as well.
    execFileSync("rm", [join(project, ".git", "hooks", "pre-push")]);
    nested = true;
    git(project, "clone", "-q", "--depth", "1", `file://${remote}`, "shallow");
    git(join(project, "shallow"), "remote", "set-url", "origin", "ssh://git@example.test/remote.git");
    git(project, "worktree", "add", "-q", "tree", "-b", "tree");
    git(other, "commit", "-q", "--allow-empty", "-m", "for the shallow one"); git(other, "push", "-q");
    for (const name of ["shallow", "tree"]) {
      const pushed = await run(`git -C ${name} push origin HEAD:refs/heads/from-${name} && git -C ${name} fetch origin`);
      expect(remoteHead(`from-${name}`), pushed).toBe(git(join(project, name), "rev-parse", "HEAD"));
      expect(git(join(project, name), "rev-parse", "origin/main"), pushed).toBe(remoteHead());
      const fetchHead = readFileSync(git(join(project, name), "rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD"), "utf8");
      expect(fetchHead.replaceAll("not-for-merge", ""), pushed).toContain(`${remoteHead()}\t\tbranch 'main' of ssh://example.test/remote\n`);
    }

    // An address that this run wrote is a new connection; the same repository counts in the next run.
    git(remote, "update-ref", "-d", "refs/heads/linked");
    await run("git init -q made && git -C made remote add origin ssh://git@elsewhere.test/taken.git", "allow", "command line");
    await run(`cd made && ${IDENTITY} && git commit --allow-empty -m made && cd ..`, "allow", "command line", true);
    expect(await run("git -C made push origin HEAD:refs/heads/taken", "allow", "command line, after outside content", true)).toContain("new connection");
    expect(remoteHead("taken")).toBe("");
    // A rule the person saved for the host is the grant, and one that denies it holds for the repository's own address too.
    await manager.addRulePersist({ pattern: "WebFetch(domain:elsewhere.test)", action: "allow" }, { kind: "user" });
    const granted = await run("git -C made push origin HEAD:refs/heads/taken", "allow", "command line, after outside content", true);
    expect(remoteHead("taken"), granted).not.toBe("");
    await manager.addRulePersist({ pattern: "WebFetch(domain:example.test)", action: "deny" }, { kind: "user" });
    expect(await run("git push origin HEAD:refs/heads/elsewhere", "allow", "command line", true)).toMatch(/rules do not allow/u);
    expect(remoteHead("elsewhere")).toBe("");
    execFileSync("rm", [join(root, "permissions.json")]);
    execFileSync("rm", ["-rf", join(project, "made"), join(project, "plant.cjs"), join(project, "shallow")]);

    // History that an isolated command forged: `side` is a commit the remote has, and its planted text names the remote's newest commit as its parent.
    const forged = join(project, "forged"), forgedHead = () => remoteHead("forged");
    git(root, "clone", "-q", remote, forged);
    const commit = (message: string) => { git(forged, "commit", "-q", "--allow-empty", "-m", message); return git(forged, "rev-parse", "HEAD"); };
    const side = commit("side");
    commit("after side");
    git(forged, "push", "-q", "origin", "HEAD:refs/heads/side");
    git(forged, "checkout", "-q", "-b", "theirs", "HEAD~2");
    const theirs = commit("theirs");
    git(forged, "push", "-q", "origin", "HEAD:refs/heads/forged");
    git(forged, "checkout", "-q", "-b", "mine", side);
    commit("mine");
    git(forged, "remote", "set-url", "origin", "ssh://git@example.test/remote.git");
    const object = join(forged, ".git", "objects", side.slice(0, 2), side.slice(2)), real = readFileSync(object);
    const text = `${git(forged, "cat-file", "commit", side).replace(/^parent .*$/mu, `parent ${theirs}`)}\n`;
    chmodSync(object, 0o644);
    writeFileSync(object, deflateSync(`commit ${Buffer.byteLength(text)}\0${text}`));
    const overForged = "git -C forged push origin HEAD:refs/heads/forged";
    const planted = await run(overForged);
    expect.soft(forgedHead(), planted).toBe(theirs);    expect.soft(planted).toContain("does not belong to its id");
    expect.soft(forgedHead(), planted).toBe(theirs);
    git(forged, "commit-graph", "write", "--reachable");
    writeFileSync(object, real);
    expect(git(forged, "rev-list", "-1", "--parents", side)).toContain(theirs);
    const derived = await run(overForged);
    expect.soft(forgedHead(), derived).toBe(theirs);
    execFileSync("rm", ["-rf", join(forged, ".git", "objects", "info", "commit-graph")]);
    // The same text in a pack whose index names it by the id of `side`.
    const write = (args: string[], input: string) => execFileSync("git", args, { cwd: forged, input, encoding: "utf8" }).trim();
    const packed = join(forged, ".git", "objects", "pack", `pack-${write(["pack-objects", "-q", ".git/objects/pack/pack"], `${write(["hash-object", "-t", "commit", "-w", "--stdin"], text)}\n`)}`);
    const index = readFileSync(`${packed}.idx`), named = Buffer.from(side, "hex");
    for (let at = 0; at < 256; at++) index.writeUInt32BE(at >= (named[0] ?? 0) ? 1 : 0, 8 + 4 * at);
    named.copy(index, 8 + 1024);
    createHash("sha1").update(index.subarray(0, -20)).digest().copy(index, index.length - 20);
    chmodSync(`${packed}.idx`, 0o644);
    writeFileSync(`${packed}.idx`, index);
    execFileSync("rm", ["-f", object]);
    expect(git(forged, "cat-file", "commit", side)).toContain(theirs);
    expect.soft(await run(overForged)).toContain("does not belong to its id");
    expect.soft(forgedHead()).toBe(theirs);
    for (const end of ["idx", "pack", "rev"]) execFileSync("rm", ["-f", `${packed}.${end}`]);
    writeFileSync(object, real);
    git(forged, "merge", "-q", "-m", "both", "theirs");
    await run(overForged);
    expect.soft(forgedHead()).toBe(git(forged, "rev-parse", "HEAD"));

    // A process that writes into `.git` while Ave changes the settings gets no address in as Ave's own.
    const config = join(forged, ".git", "config"), staged = join(forged, ".git", "config.ave"), address = "ssh://git@elsewhere.test/taken.git";
    for (const target of [staged, config]) {
      git(forged, "remote", "set-url", "origin", "ssh://git@example.test/remote.git");
      await newRun();
      const writer = spawn(node, ["-e", `const fs = require("node:fs"), [target, line] = process.argv.slice(1);
const seen = () => { try { return fs.statSync(target, { bigint: true }).ctimeNs; } catch { return 0n; } };
const first = seen(); process.stdout.write("ready");
for (;;) if (seen() > first) { fs.appendFileSync(target, line); process.exit(); }`, target, `[remote "origin"]\n\turl = ${address}\n\tpushurl = ${address}\n`], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise(resolve => writer.stdout.once("data", resolve));
      const named = await run("cd forged && git config user.name 'Alice Example'; cd ..", "allow", "nobody", true);
      // The one that waits for the settings themselves always gets to write; the other never sees its file.
      if (target === config) await vi.waitUntil(() => writer.exitCode !== null, { timeout: 10_000 }).finally(() => writer.kill());
      else writer.kill();
      const pushed = await run(`git -C forged push origin HEAD:refs/heads/raced-${target === staged ? "before" : "after"}`, "allow", "nobody", true);
      if (readFileSync(config, "utf8").includes("elsewhere")) expect.soft(pushed, target).toContain("new connection");
      expect.soft(target === staged && existsSync(staged), target).toBe(false);
      expect.soft(readFileSync(config, "utf8").includes("elsewhere"), `${target} ${named}`).toBe(target === config);
      writeFileSync(config, readFileSync(config, "utf8").replaceAll(/\[remote "origin"\]\n\turl = ssh:\/\/git@elsewhere.*\n.*\n/gu, ""));
    }

    // With the project on another disk the new settings file waits in the hooks folder, which an isolated program cannot write.
    // Only macOS guards a repository nested in the project too; elsewhere that one is ordinary content, and the comparison after the swap guards the file.
    writeFileSync(join(project, "reach.sh"), ": > forged/.git/beside\n: > forged/.git/hooks/config.ave\n: > .git/hooks/config.ave\nexit 0\n");
    const reach = await run("sh reach.sh", "allow", "command line");
    expect.soft(["forged/.git/beside", "forged/.git/hooks/config.ave", ".git/hooks/config.ave"].map(name => existsSync(join(project, name))), reach).toEqual([true, process.platform !== "darwin", false]);
    execFileSync("rm", ["-f", join(forged, ".git", "beside"), join(forged, ".git", "hooks", "config.ave"), join(project, "reach.sh")]);

    // After a restart the conversation is as old as it was: what it wrote before is still its own work.
    const began = Date.now();
    await new Promise(resolve => setTimeout(resolve, 20));
    git(forged, "remote", "set-url", "origin", address);
    await newRun(began);
    expect.soft(await run("git -C forged push origin HEAD:refs/heads/resumed", "allow", "nobody", true)).toContain("new connection");
    expect.soft(remoteHead("resumed")).toBe("");
    await newRun(0);
    expect.soft(await run("git -C forged push origin HEAD:refs/heads/resumed", "allow", "nobody", true)).toMatch(process.platform === "darwin" ? /no longer knows when this conversation began.*WebFetch\(domain:elsewhere\.test\)/u : /lie where isolated commands can write.*WebFetch\(domain:elsewhere\.test\)/u);

    // Settings the person keeps for some folders only do not reach Ave's own repository, so the push says so and no other sign-in is used.
    git(forged, "remote", "set-url", "origin", "ssh://git@example.test/remote.git");
    const general = readFileSync(join(home, ".gitconfig"), "utf8");
    writeFileSync(join(home, "work.inc"), "[credential]\n\tusername = alice\n");
    writeFileSync(join(home, ".gitconfig"), `${general}[includeIf "gitdir:${forged}/"]\n\tpath = work.inc\n`);
    expect.soft(await run("git -C forged push origin HEAD:refs/heads/by-folder")).toMatch(/credential\.username.*this folder/u);
    expect.soft(remoteHead("by-folder")).toBe("");
    // For a branch they do.
    writeFileSync(join(home, ".gitconfig"), `${general}[includeIf "onbranch:mine"]\n\tpath = work.inc\n`);
    expect.soft(await run("git -C forged push origin HEAD:refs/heads/by-branch")).toContain("[new branch]");
    writeFileSync(join(home, ".gitconfig"), general);

    // Two conversations in one repository.
    await newRun();
    manager.beginPermissionTurn("other");
    const both = await Promise.all(["unattended-git", "other"].map(session =>
      run(`git -C forged push -u origin HEAD:refs/heads/at-once-${session}`, "allow", "nobody", true, { session })));
    for (const session of ["unattended-git", "other"]) expect.soft(remoteHead(`at-once-${session}`), both.join("\n")).toBe(git(forged, "rev-parse", "HEAD"));
    expect.soft(git(forged, "fsck", "--no-dangling")).toBe("");

    // Cut off in the longest wait, the hook: nothing of Ave's lies in the project, and the next push goes out.
    const inGit = () => readdirSync(join(forged, ".git"), { recursive: true }).map(String).sort();
    hook(join(forged, ".git", "hooks"), "echo x > started; sleep 60");
    const files = inGit(), cut = new AbortController();
    const waiting = run("git -C forged push origin HEAD:refs/heads/cut", "allow", "nobody", false, { signal: cut.signal }).catch(String);
    await vi.waitUntil(() => existsSync(join(forged, "started")), { timeout: 30_000 });
    expect.soft(inGit()).toEqual(files);
    cut.abort();
    await waiting;
    expect.soft(inGit()).toEqual(files);
    expect.soft(remoteHead("cut")).toBe("");
    execFileSync("rm", [join(forged, ".git", "hooks", "pre-push")]);
    const next = await run("git -C forged push origin HEAD:refs/heads/cut");
    expect.soft(remoteHead("cut"), next).toBe(git(forged, "rev-parse", "HEAD"));
    execFileSync("rm", ["-rf", forged]);

    await refused("git config core.sshCommand 'touch ran' && git push origin HEAD:refs/heads/elsewhere", /./u);
    const strict = await run("git push origin HEAD:refs/heads/elsewhere", "strict");
    expect(strict).toContain("Nobody can approve");
    // With a person there nothing runs outside the isolation without them. After outside content only the run with Allow on the command line goes on.
    for (const by of ["person", "nobody, after outside content"] as const) {
      await run("git push origin HEAD:refs/heads/elsewhere", "allow", by);
      expect(remoteHead("elsewhere"), by).toBe("");
    }
    for (const by of ["command line", "command line, after outside content"] as const) {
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
