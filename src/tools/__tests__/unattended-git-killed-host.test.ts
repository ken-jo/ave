// What a push leaves behind when the host process dies in the middle of it. The host is a child this test starts and kills by its own handle.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTmpDir, createChildTracker } from "../../__tests__/support/tmp-dir-teardown.js";
import { tsxChildEnv } from "../../__tests__/support/tsx-child-env.js";
import { sweepSandboxPrivateRoot } from "../../boot/steps/sandbox-init.js";
import { shellQuote } from "../../lib/shell-resolver.js";

const here = dirname(fileURLToPath(import.meta.url)), repoRoot = resolve(here, "../../..");
const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
const children = createChildTracker();
let root = "", project = "", remote = "", env: NodeJS.ProcessEnv = {};

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const inGit = (): string[] => readdirSync(join(project, ".git"), { recursive: true }).map(String).sort();
const remoteHead = (): string => git(remote, "for-each-ref", "--format=%(objectname)", "refs/heads/main");

function startHost(stopAt: string) {
  const child = children.track(spawn(node, ["--import=tsx", join(here, "support", "unattended-git-host-child.ts"), project, stopAt],
    { cwd: repoRoot, env, stdio: ["ignore", "ignore", "inherit", "ipc"] }));
  const told: { homes?: string; at?: string; output?: string; ok?: boolean } = {};
  child.on("message", message => Object.assign(told, message));
  const gone = new Promise(done => child.once("close", done));
  return { child, told, gone };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ave-killed-host-")));
  project = join(root, "project");
  remote = join(root, "remote.git");
  const home = join(root, "home"), ssh = join(home, "ssh.sh");
  for (const folder of [project, home]) mkdirSync(folder);
  // The made-up server answers only once `hold` is gone, and waits no longer than half a minute.
  writeFileSync(ssh, `#!/bin/sh\n: > ${shellQuote(join(root, "reached"))}\nn=0\nwhile [ -e ${shellQuote(join(root, "hold"))} ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done
for last; do :; done\nexec git "$(echo "$last" | sed "s/^git-//; s/ .*//")" ${shellQuote(remote)}\n`);
  chmodSync(ssh, 0o755);
  writeFileSync(join(home, ".gitconfig"), `[core]\n\tsshCommand = ${JSON.stringify(shellQuote(ssh))}\n[ssh]\n\tvariant = simple\n[init]\n\tdefaultBranch = main\n[user]\n\tname = Bob Example\n\temail = bob@example.invalid\n`);
  env = tsxChildEnv({ HOME: home, AVE_HOME: join(root, "state"), GIT_CONFIG_NOSYSTEM: "1" });
  git(root, "init", "-q", "--bare", remote);
  git(project, "init", "-q");
  git(project, "commit", "-q", "--allow-empty", "-m", "first");
  git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
  const hook = join(project, ".git", "hooks", "pre-push");
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\ncat > /dev/null\n");
  chmodSync(hook, 0o755);
});
afterEach(async () => {
  rmSync(join(root, "hold"), { force: true });
  await children.reap();
  await cleanupTmpDir(root);
});

it.runIf(process.platform !== "win32").each([
  ["while the server is asked", "server", false],
  ["during the hook", "hook", false],
  ["after the push, before the project hears of it", "handover", true],
] as const)("leaves the project whole when the host is killed %s", async (_name, at, arrived) => {
  const before = inGit(), commit = git(project, "rev-parse", "HEAD");
  if (at === "server") writeFileSync(join(root, "hold"), "");
  const first = startHost(at);
  await vi.waitUntil(() => at === "server" ? existsSync(join(root, "reached")) : first.told.at === at, { timeout: 40_000 });
  first.child.kill("SIGKILL");
  await first.gone;
  rmSync(join(root, "hold"), { force: true });
  expect(first.told.output).toBeUndefined();
  expect(inGit()).toEqual(before);
  expect(remoteHead()).toBe(arrived ? commit : "");

  // The next start takes away the private folder it left.
  const homes = first.told.homes ?? "";
  expect(homes.startsWith(root)).toBe(true);
  expect(readdirSync(homes)).toHaveLength(1);
  expect(await sweepSandboxPrivateRoot(homes, new Set())).toEqual({ removed: 1, kept: 0 });

  const second = startHost("");
  await second.gone;
  expect(second.told.ok, second.told.output).toBe(true);
  expect(remoteHead()).toBe(commit);
  expect(git(project, "config", "branch.main.merge")).toBe("refs/heads/main");
  expect(git(project, "fsck")).toBe("");
  expect(readdirSync(homes)).toEqual([]);
}, 120_000);
