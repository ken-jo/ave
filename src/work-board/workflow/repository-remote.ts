import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { hasControlChars } from "../../shared/display-safe-text.js";
import { COMMIT_ID, type HostGit, HostGitError, readRemoteUrl, REMOTE_NAME, remoteGitCall, SIGN_IN_FAILURE, withoutUrlSecrets } from "./host-git.js";

/** One part of a line of git work that only the host can do: it needs the person's sign-in, or the repository's settings. */
export type UnattendedGitStep =
  | { kind: "push"; remote?: string; refs: readonly string[]; flags: readonly string[]; upstream: boolean; dryRun: boolean; skipsHook: boolean }
  /** `merge`: the options of a `git pull`, whose merge runs isolated after this fetch. */
  | { kind: "fetch"; remote?: string; refs: readonly string[]; flags: readonly string[]; all: boolean; merge?: readonly string[] }
  | { kind: "author"; key: "user.name" | "user.email"; value: string };

/** What a repository's pre-push hook is given. `folder`: the hooks folder, when the isolated git would not find it by itself. */
export interface PrePushHook { folder?: string; remote: string; url: string; updates: readonly string[] }

export interface UnattendedGitHost {
  git: HostGit;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Whether an isolated command of this conversation may have written the file. */
  isolatedCanWrite(path: string): boolean;
  /** Runs the hook in the isolation. */
  runPrePush(hook: PrePushHook): Promise<{ ok: boolean; output: string }>;
}

/** `merge`: what a pull has to merge now. */
export interface UnattendedGitResult { ok: boolean; output: string; merge?: string }

class Refusal extends Error {}
const refuse = (reason: string): never => { throw new Refusal(reason); };

// Settings of the repository through which git would start a program, load other settings, sign in otherwise or connect to another place.
const DECIDES_FOR_GIT = /^(?:include|includeif|credential|http|url|protocol|ssh)\.|^core\.(?:sshcommand|gitproxy|askpass|alternaterefscommand)$|^remote\..*\.(?:vcs|proxy|proxyauthmethod|uploadpack|receivepack)$|^(?:fetch|transfer)\.bundleuri$/su;
const REF_OPERAND = /^(?![-+:])[^\s:]+(?::(?!-)[^\s:]+)?$/u;
// Only phrases git itself writes are shown: a sign-in program can write its secrets to the same output.
const KNOWN_FAILURE = new RegExp(`${SIGN_IN_FAILURE.source}|could not resolve host|repository not found|has no upstream branch|does not match any|couldn't find remote ref|refusing to fetch into|(?:connection|operation) timed out|unable to access|not currently on a branch|cannot lock ref`, "iu");

interface Repository { common: string; top: string; settings: { own: boolean; key: string; value: string }[]; hooks: { folder: string; own: boolean } }

/** Runs one step. Nothing git or a sign-in program wrote is passed on but git's own result lines and known phrases. */
export async function runUnattendedGitStep(host: UnattendedGitHost, step: UnattendedGitStep): Promise<UnattendedGitResult> {
  const run = async (args: readonly string[]) => host.git.run(host.cwd, args, { ...remoteGitCall(host.timeoutMs), ...(host.signal ? { signal: host.signal } : {}) });
  const read = async (args: readonly string[], otherwise: string): Promise<string> => {
    const { code, stdout } = await run(args);
    return code === 0 ? stdout.replace(/\n$/u, "") : refuse(otherwise);
  };

  /** Nothing an isolated command could have written may choose a program, other settings or other objects for git here. */
  async function inspect(): Promise<Repository> {
    const [top = "", common = ""] = (await read(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], "No repository was found in this folder.")).split("\n");
    const fields = (await read(["config", "--null", "--show-scope", "--show-origin", "--includes", "--list"], "The settings of the repository could not be read.")).split("\0");
    const settings: Repository["settings"] = [];
    for (let at = 0; at + 2 < fields.length; at += 3) {
      const [scope = "", origin = "", entry = ""] = fields.slice(at, at + 3);
      if (scope === "command") continue;
      const own = scope !== "system" && scope !== "global";
      const [key = "", ...value] = entry.split("\n");
      const shown = `${key.slice(0, key.indexOf("."))}${key.slice(key.lastIndexOf("."))}`;
      if (own && DECIDES_FOR_GIT.test(key)) refuse(`The repository's own settings hold ${shown}, which Ave does not follow outside the isolation.`);
      if (!own && origin.startsWith("file:") && host.isolatedCanWrite(resolve(host.cwd, origin.slice(5)))) refuse("A git settings file of the user lies in a folder that isolated commands can write.");
      settings.push({ own, key, value: value.join("\n") });
    }
    const objects = join(common, "objects");
    const linked = (folder: string): boolean => lstatSync(folder).isSymbolicLink() || readdirSync(folder, { withFileTypes: true }).some(entry => entry.isSymbolicLink());
    if (existsSync(join(objects, "info", "alternates")) || [objects, join(objects, "pack")].some(folder => existsSync(folder) && linked(folder))) {
      refuse("The repository takes objects from another place.");
    }
    return { top, common, settings, hooks: await hooksFolder(top, common) };
  }

  async function hooksFolder(top: string, common: string): Promise<Repository["hooks"]> {
    const { code, stdout } = await run(["config", "--null", "--show-scope", "--type=path", "--get-all", "core.hooksPath"]);
    const fields = code === 0 ? stdout.split("\0") : refuse("The hooks folder of the repository could not be read.");
    let found = { folder: join(common, "hooks"), own: true };
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const [scope, folder = ""] = fields.slice(at, at + 2);
      // Git runs hooks from the top of the working tree. The command's own entry is the host's switch.
      if (scope !== "command") found = { folder: isAbsolute(folder) ? folder : resolve(top, folder), own: scope === "local" || scope === "worktree" };
    }
    return found;
  }

  function hasHook({ settings, hooks }: Repository, event: string): boolean {
    if (settings.some(({ key, value }) => /^hook\..*\.event$/su.test(key) && value === event)) refuse(`A ${event} hook is set in the git settings, which Ave cannot run here.`);
    const file = join(hooks.folder, event);
    if (!existsSync(file) && !existsSync(`${file}.exe`)) return false;
    // As git does, a file that is not executable is no hook.
    try { accessSync(existsSync(file) ? file : `${file}.exe`, constants.X_OK); return true; } catch { return false; }
  }

  const branch = async (): Promise<string | undefined> => {
    const { code, stdout } = await run(["symbolic-ref", "--short", "-q", "HEAD"]);
    return code === 0 ? stdout.trim() : undefined;
  };

  /** The remote by its name in the settings, as git chooses it, and the address without sign-in data. */
  async function remoteOf({ settings }: Repository, named: string | undefined, use: "push" | "fetch"): Promise<{ remote: string; url: string }> {
    const remotes = [...new Set(settings.flatMap(({ key }) => /^remote\.(.+)\.url$/su.exec(key)?.[1] ?? []))];
    const current = named === undefined ? await branch() : undefined;
    const last = (key: string): string | undefined => settings.filter(entry => entry.key === key).at(-1)?.value;
    const remote = named ?? (use === "push" ? last(`branch.${current}.pushremote`) ?? last("remote.pushdefault") : undefined)
      ?? last(`branch.${current}.remote`) ?? (remotes.length === 1 ? remotes[0]! : "origin");
    if (!REMOTE_NAME.test(remote) || !remotes.includes(remote)) refuse("Ave reaches only a remote that the repository's settings name.");
    const found = await readRemoteUrl(host.git, host.cwd, remote, remoteGitCall(host.timeoutMs), use);
    return "url" in found ? { remote, url: withoutUrlSecrets(found.url) } : refuse("The remote has no single https or ssh address.");
  }

  async function push(asked: Extract<UnattendedGitStep, { kind: "push" }>): Promise<UnattendedGitResult> {
    if (asked.skipsHook) refuse("Ave does not push with --no-verify when nobody is there. Push without it.");
    const repository = await inspect();
    if (hasHook(repository, "reference-transaction")) refuse("The repository has a reference-transaction hook, which cannot run with the sign-in.");
    const { remote, url } = await remoteOf(repository, asked.remote, "push");
    const fixed = ["--porcelain", "--no-signed", "--recurse-submodules=no"];
    const planned = await run(["push", "--dry-run", ...fixed, ...asked.flags, remote, ...asked.refs]);
    const rows = pushRows(planned.stdout);
    const stopped = rows.filter(({ flag }) => "!+-".includes(flag));
    if (stopped.length > 0) {
      const forced = stopped.some(({ flag }) => flag !== "!");
      return { ok: false, output: `${forced ? "Ave does not push what overwrites or deletes at the remote when nobody is there.\n" : ""}${listed(url, stopped)}` };
    }
    if (planned.code !== 0) return failed("push", url, planned.stderr);
    if (asked.dryRun) return { ok: true, output: listed(url, rows) };
    const updates: (PushRow & { id: string; old: string })[] = [];
    for (const row of rows) {
      if (row.flag === "=") continue;
      const id = await read(["rev-parse", "--verify", "--quiet", row.from], "A ref to push could not be read.");
      const before = /^([0-9a-f]{4,64})\.\./u.exec(row.summary)?.[1];
      const old = before === undefined ? "0".repeat(id.length) : await read(["rev-parse", "--verify", "--quiet", `${before}^{object}`], "A ref of the remote could not be read.");
      if (!COMMIT_ID.test(id) || !COMMIT_ID.test(old) || !row.to.startsWith("refs/")) refuse("A ref to push could not be read.");
      updates.push({ ...row, id, old });
    }
    let output = "";
    if (updates.length > 0) {
      if (hasHook(repository, "pre-push")) {
        const { folder, own } = repository.hooks;
        const hook = await host.runPrePush({ ...(own ? {} : { folder }), remote, url, updates: updates.map(({ from, id, to, old }) => `${from} ${id} ${to} ${old}`) });
        output = hook.output.trim() === "" ? "" : `${hook.output.trimEnd()}\n`;
        if (!hook.ok) return { ok: false, output: `${output}The pre-push hook did not pass, so nothing was pushed.` };
        // The hook ran for a while: the address and the settings must still be the ones that were checked.
        if ((await remoteOf(await inspect(), remote, "push")).url !== url) refuse("The address of the remote changed, so nothing was pushed.");
      }
      const sent = await run(["push", ...fixed, "--no-follow-tags", ...asked.flags.filter(flag => flag === "--atomic"), remote, ...updates.map(({ id, to }) => `${id}:${to}`)]);
      const answer = pushRows(sent.stdout).map(row => ({ ...row, from: updates.find(({ to }) => to === row.to)?.from ?? row.from }));
      if (sent.code !== 0) return answer.some(({ flag }) => flag === "!") ? { ok: false, output: output + listed(url, answer) } : failed("push", url, sent.stderr, output);
      output += listed(url, answer);
    } else output = "Everything up-to-date";
    if (!asked.upstream) return { ok: true, output };
    for (const { from, to } of rows) {
      const name = from === "HEAD" ? await branch() : from.startsWith("refs/heads/") ? from.slice("refs/heads/".length) : undefined;
      if (name === undefined || !to.startsWith("refs/heads/")) continue;
      await read(["config", "--local", `branch.${name}.remote`, remote], "The upstream branch could not be recorded.");
      await read(["config", "--local", `branch.${name}.merge`, to], "The upstream branch could not be recorded.");
      output += `\nbranch '${name}' set up to track '${remote}/${to.slice("refs/heads/".length)}'.`;
    }
    return { ok: true, output };
  }

  async function fetch(asked: Extract<UnattendedGitStep, { kind: "fetch" }>): Promise<UnattendedGitResult> {
    const repository = await inspect();
    if (hasHook(repository, "reference-transaction")) refuse("The repository has a reference-transaction hook, which cannot run with the sign-in.");
    const names = asked.all ? [...new Set(repository.settings.flatMap(({ key }) => /^remote\.(.+)\.url$/su.exec(key)?.[1] ?? []))] : [asked.remote];
    const output: string[] = [];
    let used = "";
    for (const name of names) {
      const { remote, url } = await remoteOf(repository, name, "fetch");
      used = remote;
      const { code, stderr } = await run(["fetch", "--no-recurse-submodules", ...asked.flags, remote, ...asked.refs]);
      if (code !== 0) return failed("fetch", url, stderr, output.map(line => `${line}\n`).join(""));
      const rows = stderr.split("\n").filter(line => /^ [ +*t=-] \S.* -> \S+(?: {2}\([\w ]+\))?$/u.test(line) && !hasControlChars(line));
      output.push([`From ${url}`, ...rows].join("\n"));
    }
    if (asked.merge === undefined) return { ok: true, output: output.join("\n") };
    const file = await read(["rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD"], "What was fetched could not be read.");
    const wanted = readFileSync(file, "utf8").split("\n").flatMap(line => { const found = /^([0-9a-f]{40,64})\t\t(?:branch '(.+?)' of )?/u.exec(line); return found ? [{ id: found[1]!, name: found[2] }] : []; });
    if (wanted.length !== 1) refuse("The fetch names no single branch to merge. Name the remote and the branch.");
    const { id, name } = wanted[0]!;
    const tracking = `refs/remotes/${used}/${name}`;
    const known = name === undefined ? undefined : await run(["rev-parse", "--verify", "--quiet", tracking]);
    return { ok: true, output: output.join("\n"), merge: known?.code === 0 && known.stdout.trim() === id ? tracking : id };
  }

  async function author({ key, value }: Extract<UnattendedGitStep, { kind: "author" }>): Promise<UnattendedGitResult> {
    if (value.trim() === "" || value.length > 256 || value.startsWith("-") || hasControlChars(value) || /[<>]/u.test(value)) refuse("The author's name or address is not one git can use.");
    await inspect();
    await read(["config", "--local", key, value], "The author could not be written to the repository's settings.");
    return { ok: true, output: "" };
  }

  try {
    if (step.kind !== "author" && !step.refs.every(ref => REF_OPERAND.test(ref))) refuse("A ref of this command has a form that Ave does not use when nobody is there.");
    return await (step.kind === "push" ? push(step) : step.kind === "fetch" ? fetch(step) : author(step));
  } catch (error) {
    host.signal?.throwIfAborted();
    if (error instanceof Refusal) return { ok: false, output: error.message };
    if (error instanceof HostGitError) return { ok: false, output: error.reason === "held" ? "Another isolated command still works in this repository." : `git could not run: ${error.reason}` };
    throw error;
  }
}

interface PushRow { flag: string; from: string; to: string; summary: string }

function pushRows(porcelain: string): PushRow[] {
  return porcelain.split("\n").flatMap(line => {
    const [, flag, from, to, summary] = /^([ +*=!-])\t([^\t:]*):([^\t]+)\t(.+)$/u.exec(line) ?? [];
    return flag === undefined || hasControlChars(summary!) ? [] : [{ flag, from: from!, to: to!, summary: summary! }];
  });
}

function listed(url: string, rows: readonly PushRow[]): string {
  return [`To ${url}`, ...rows.map(({ flag, from, to, summary }) => ` ${flag} ${summary} ${from} -> ${to}`)].join("\n");
}

function failed(what: string, url: string, stderr: string, before = ""): UnattendedGitResult {
  const phrase = KNOWN_FAILURE.exec(stderr)?.[0];
  return { ok: false, output: `${before}git ${what} failed for ${url}${phrase === undefined ? "" : `: ${phrase}`}` };
}
