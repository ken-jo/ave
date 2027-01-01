import type { ChildProcessByStdio } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { getIsPackaged, isConfigured, isPackagedElectronProcess } from "../../boot/dev-flags.js";
import { createLogger } from "../../lib/logger.js";
import { forceKillManagedChildProcess } from "../../main/managed-child-processes.js";
import { buildHostGitArgs, HOOK_EVENTS, HOOK_EVENTS_VALIDATED, spawnHostGitIfWorkspaceFree } from "../../shared/host-git.js";
import { parseGitVersion } from "../../shared/git-version.js";
import { hasControlChars, hasInvisibleOrReorderingChars } from "../../shared/display-safe-text.js";
import { escapeRegExp } from "../../shared/escape-reg-exp.js";
import { hasExactKeys, isPlainRecord } from "../../shared/is-record.js";
import { canonicalWorkflowJson } from "../../shared/workflow-template-output.js";
import type { RequestedOutputDecl } from "../../shared/workflow-template-types.js";
import { runBranch } from "./workspace-layout.js";
import { absolutePosixSearchPath, executableIdentitySync, type GitDiscovery, installerGitRoot, withHostGitRecovery } from "../../shared/host-git-executable.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { hostPlatform } from "../../shared/platform.js";

const log = createLogger("work-board-host-git");

const GIT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** How long a process that was stopped, or that has exited, may keep its pipes open before the call is refused without it. */
const GIT_TEARDOWN_MS = 5_000;

/** On top of the host floor: no credential, prompt, signing or signature check, external diff, transport, submodule recursion or
 * background maintenance. */
const HARDENED_CONFIG = [
  "credential.helper=", "core.askPass=", "commit.gpgSign=false", "tag.gpgSign=false", "merge.verifySignatures=false", "diff.external=",
  "protocol.allow=never", "submodule.recurse=false", "gc.auto=0", "maintenance.auto=false", "user.useConfigOnly=true",
] as const;
/**
 * What git is given of the host's environment, the name taken in upper case on Windows where case does not tell variables apart: what
 * starts a process here and how a program is looked up, where the user's own configuration files are, the temporary folder, the language and the time zone. Every other
 * variable would choose for git a program, a transport, a repository, a way of matching paths or settings of the host's, and the git
 * variables a call carries besides are the host's own: no transport at all, no object fetched on demand, no prompt.
 *
 * The user's configuration files, and the files they include, are read as the user's own policy, `safe.directory` too: what the host
 * relies on it sets itself, on the command line, which git reads after every file, and a hook of any event is switched off as a whole.
 * Settings an inherited variable gives at the command line's level are not taken.
 */
const INHERITED_ENV = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "PROGRAMDATA", "NODEFAULTCURRENTDIRECTORYINEXEPATH",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
  "TEMP", "TMP", "TMPDIR", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TZ",
]);
const HTTPS_PUSH_BOOLEAN_CONFIG = {
  "http.followredirects": "false",
  "http.savecookies": "false",
};
const HTTPS_PUSH_CONFIG = {
  "http.extraheader": "",
  "http.cookiefile": "",
  "http.curloptresolve": "",
  "http.useragent": "",
};
const WORKFLOW_PUSH_CONFIG = [
  "core.askPass=", "credential.interactive=never", "push.followTags=false", "push.recurseSubmodules=no", "push.gpgSign=false",
  "push.pushOption=", "push.negotiate=false", "push.useForceIfIncludes=false", "submodule.recurse=false",
  ...Object.entries({ ...HTTPS_PUSH_CONFIG, ...HTTPS_PUSH_BOOLEAN_CONFIG }).map(([key, value]) => `${key}=${value}`),
  "gc.auto=0", "maintenance.auto=false", "protocol.ext.allow=never",
] as const;
const WORKFLOW_PUSH = Symbol("workflow-push");
const OWN_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" } as const;

interface HostGitResult { code: number; stdout: string; stderr: string }
/** `worktree`: the registration and the folder git works on, given to it outright; it then reads no `.git` file to find them.
 * `exact`: the answer holds names the caller compares, looks up on disk or hands back to git, so it must be text as it stands: one
 * that is not would be read as other names, and is refused as `not-text` when `exact` is true. Use `"latin1"` to preserve each stdout
 * byte as a code unit for binary classification. `repository`: verified routing for an isolated call; the caller
 * checks the supplied object directory for on-disk alternates. `paths`: the paths the call is about, each given to git as
 * that one path and never as a pattern; an argument list carries none. `deadline` is a `performance.now()` timestamp for preflight and launch.
 * `bytes`: git runs in the C locale, so a pattern it is given matches a name byte for byte; in the host's own locale, one whose
 * characters the name's bytes are not would match no part of it. */
export interface HostGitCall { stdin?: string; holdPreparedRef?: (signal: AbortSignal) => Promise<void>; signal?: AbortSignal;
  refreshLaunch?: () => Promise<boolean>; canLaunch?: () => boolean;
  [WORKFLOW_PUSH]?: true; drivers?: readonly string[]; isolated?: boolean; exact?: boolean | "latin1"; bytes?: boolean;
  staging?: { index: string; alternate: string }; objectDirectory?: string; stdinFd?: number;
  repository?: { gitDir: string; commonDir: string; objectDirectory: string; workTree?: string };
  committedAttributes?: { emptyFile: string };
  worktree?: { gitDir: string; workTree: string }; paths?: readonly string[]; requiresFloor?: boolean; deadline?: number }
/** Bytes as the text they are and nothing else: no byte replaced, no leading mark dropped. Throws for bytes that are no text. */
const STRICT_TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export class HostGitError extends Error {
  constructor(readonly reason: "unavailable" | "held" | "timeout" | "output-limit" | "terminated" | "driver-name" | "not-text" | "authority-revoked", message: string, options?: ErrorOptions) { super(message, options); }
}

/** The git a host call starts: an absolute program and, for the installation the app bundles, the search path and system folder its
 * discovery probed it with. */
interface HostGitProgram { path: string; identity: string; bundled?: { searchPath: string; systemRoot: string } }
/** Runs `use` with the git the host resolved, or null when it resolved none; a program that could not be started is resolved again. */
export type HostGitResolver = <T>(use: (git: HostGitProgram | null) => Promise<T>, deadline?: number) => Promise<T>;

function hostGitProgram(git: NonNullable<GitDiscovery["git"]>): HostGitProgram {
  return {
    path: git.path,
    identity: git.identity,
    ...git.installer === undefined ? {} : { bundled: { searchPath: git.options.env.PATH ?? "", systemRoot: git.installer.systemRoot } },
  };
}

const gitTimedOut = (): HostGitError => new HostGitError("timeout", "git did not finish in time");
function checkDeadline(deadline: number | undefined): void {
  if (deadline !== undefined && performance.now() >= deadline) throw gitTimedOut();
}

export interface HostGitDrivers {
  config: string[];
  requiredFilters: string[];
  stockSystemLfs?: true;
}

const CONFIG_SCOPES = new Set(["system", "global", "local", "worktree", "command"]);
const STOCK_LFS_COMMANDS = [
  ["filter.lfs.clean", "git-lfs clean -- %f"],
  ["filter.lfs.smudge", "git-lfs smudge -- %f"],
  ["filter.lfs.process", "git-lfs filter-process"],
] as const;

export interface HostGit {
  /** Runs one hardened git process. A non-zero exit is returned, never thrown; only a process that could not run or finish throws: one
   * that ended without an exit code, or whose pipes stayed open after it ended, is `terminated`. `isolated` runs it on no configuration but the repository's own and the call's.
   * What it wrote is given as text, a byte that is none replaced; with `exact` such an answer is refused instead. */
  run(cwd: string, args: readonly string[], options?: HostGitCall): Promise<HostGitResult>;
  /** `-c` entries that switch off every filter and merge driver the repository's configuration names, and the filter drivers it marks
   * required. With `worktree`, the configuration is read as a call given that worktree reads it: a file included for that
   * registration or its branch, and the worktree's own, name drivers that git in the project root never sees. */
  drivers(cwd: string, worktree?: HostGitCall["worktree"], options?: Pick<HostGitCall, "requiresFloor">): Promise<HostGitDrivers>;
  /** Preflight the current program. A call with `requiresFloor` also checks the resolved program on each launch attempt. */
  floorHolds(): Promise<boolean>;
}

function gitEnv(base: NodeJS.ProcessEnv, kept: (name: string) => boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) if (kept(hostPlatform.envKey(key))) env[key] = value;
  if (process.platform !== "win32" && env.PATH !== undefined) env.PATH = absolutePosixSearchPath(env.PATH);
  return { ...env, ...OWN_ENV };
}

/** Neither the system's nor the user's configuration file. */
function isolatedEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...gitEnv(base, name => INHERITED_ENV.has(name) && !name.startsWith("GIT_")), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: hostPlatform.nullDevice };
}

/** The environment in the C locale: `LC_ALL` decides over every other locale variable. */
function byteLocaleEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "LC_ALL")), LC_ALL: "C" };
}

/** A bundled installation runs on the search path and system folder it was probed with, the rest of the environment as for any git. */
function programEnv(env: NodeJS.ProcessEnv, git: HostGitProgram): NodeJS.ProcessEnv {
  if (git.bundled === undefined) return env;
  const own = new Set(["PATH", "SYSTEMROOT", "WINDIR"]);
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => !own.has(key.toUpperCase())));
  return { ...kept, PATH: git.bundled.searchPath, SystemRoot: git.bundled.systemRoot, WINDIR: git.bundled.systemRoot };
}

/** Every git call of a stage workspace goes through here: the absolute program `resolve` gives, an argument vector with no shell, a
 * timeout and a bounded output. No program resolved refuses the call as `unavailable`. */
export function createHostGit(options: { env?: NodeJS.ProcessEnv; resolve?: HostGitResolver; timeoutMs?: number; maxOutputBytes?: number; teardownMs?: number } = {}): HostGit {
  const base = options.env ?? process.env;
  const acceptsFloor = (git: NonNullable<GitDiscovery["git"]>, deadline?: number): Promise<boolean> =>
    floorHoldsOn(hostGitProgram(git), base, deadline);
  const resolver = (requiresFloor: boolean): HostGitResolver => options.resolve ?? ((use, deadline) => {
    const packaged = isConfigured() ? getIsPackaged() : isPackagedElectronProcess();
    return withHostGitRecovery(installerGitRoot(packaged), ({ git }) => use(git === null ? null : hostGitProgram(git)),
      deadline, requiresFloor ? acceptsFloor : undefined);
  });
  const env = gitEnv(base, name => INHERITED_ENV.has(name));
  const isolated = isolatedEnv(base);
  const pushEnv = gitEnv(base, name => INHERITED_ENV.has(name) || /^(?:SSH_AUTH_SOCK|GIT_(?:SSH|SSH_COMMAND|SSH_VARIANT|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_(?:KEY|VALUE)_\d+))$/u.test(name));
  pushEnv.GIT_ALLOW_PROTOCOL = "https:ssh";
  pushEnv.SSH_ASKPASS_REQUIRE = "never";
  pushEnv.GIT_NO_REPLACE_OBJECTS = "1";
  const timeoutMs = options.timeoutMs ?? TOOL_TIMEOUT_POLICY.stageWorkspaceGitMs;
  const maxOutputBytes = options.maxOutputBytes ?? GIT_MAX_OUTPUT_BYTES;
  const teardownMs = options.teardownMs ?? GIT_TEARDOWN_MS;

  const launchEnv = (call: HostGitCall): NodeJS.ProcessEnv => {
    if (call.repository) return {
      ...isolated,
      GIT_DIR: call.repository.gitDir,
      GIT_COMMON_DIR: call.repository.commonDir,
      GIT_OBJECT_DIRECTORY: call.repository.objectDirectory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: "",
      ...call.repository.workTree === undefined ? {} : { GIT_WORK_TREE: call.repository.workTree },
      ...call.committedAttributes === undefined ? {} : { GIT_ATTR_NOSYSTEM: "1" },
      GIT_NO_REPLACE_OBJECTS: "1",
    };
    const chosen = call[WORKFLOW_PUSH] ? pushEnv : call.isolated === true ? isolated : env;
    const locale = call.bytes === true ? byteLocaleEnv(chosen) : chosen;
    return {
      ...locale,
      ...(call.objectDirectory !== undefined && { GIT_OBJECT_DIRECTORY: call.objectDirectory }),
      ...(call.staging !== undefined && {
        GIT_INDEX_FILE: call.staging.index,
        // Git accepts a C-quoted path so a path-list delimiter in a directory stays literal.
        GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${call.staging.alternate.replace(/["\\]/gu, "\\$&")}"`,
      }),
    };
  };

  /** What git wrote, as the bytes it wrote. */
  async function raw(cwd: string, args: readonly string[], call: HostGitCall = {}): Promise<{ code: number; stdout: Buffer; stderr: Buffer }> {
    call.signal?.throwIfAborted();
    if (args.includes("--")) throw new Error("a path reaches git only as one of the call's paths");
    if (call.stdinFd !== undefined && (call.stdin !== undefined || call.holdPreparedRef !== undefined)) throw new Error("Git stdin has two owners");
    if (call.repository !== undefined && (call.staging !== undefined || call.objectDirectory !== undefined || call.worktree !== undefined)) {
      throw new Error("Git repository routing has two owners");
    }
    const { deadline } = call;
    const resolve = resolver(call.requiresFloor === true);
    checkDeadline(deadline);
    const config = call[WORKFLOW_PUSH] ? WORKFLOW_PUSH_CONFIG : HARDENED_CONFIG;
    const configArgs = [...config.flatMap(entry => ["-c", entry]), ...(call.drivers ?? [])];
    if (call.committedAttributes) configArgs.push("-c", `core.attributesFile=${call.committedAttributes.emptyFile}`);
    const full = [
      ...call.worktree === undefined ? [] : [`--git-dir=${call.worktree.gitDir}`, `--work-tree=${call.worktree.workTree}`],
      ...args,
      ...call.paths === undefined ? [] : ["--", ...call.paths.map(path => `:(literal)${path}`)],
    ];
    let timer: NodeJS.Timeout | undefined;
    let arm = (): void => {};
    const runResolved = async (git: HostGitProgram | null) => {
      call.signal?.throwIfAborted();
      checkDeadline(deadline);
      if (call.requiresFloor) {
        const holds = git !== null && isAbsolute(git.path) && await floorHoldsOn(git, base, deadline);
        checkDeadline(deadline);
        if (!holds) throw new HostGitError("unavailable", "the selected git has not passed the hook floor probe");
      }
      if (call.refreshLaunch && !await call.refreshLaunch()) throw new HostGitError("authority-revoked", "Git launch authority was revoked");
      clearTimeout(timer);
      try { return await start(git, cwd, buildHostGitArgs(full, { configArgs }), call); }
      catch (error) { arm(); throw error; }
    };
    if (deadline === undefined) return resolve(runResolved);
    // The managed child owns its timer from launch. A launch failure can return to preflight for recovery.
    const expired = new Promise<never>((_resolve, reject) => {
      arm = () => { timer = setTimeout(() => reject(gitTimedOut()), Math.max(0, Math.ceil(deadline - performance.now()))); };
      arm();
    });
    try { return await Promise.race([expired, resolve(runResolved, deadline)]); }
    catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") throw gitTimedOut();
      throw error;
    } finally { clearTimeout(timer); }
  }

  function start(git: HostGitProgram | null, cwd: string, args: string[], call: HostGitCall): Promise<{ code: number; stdout: Buffer; stderr: Buffer }> {
    checkDeadline(call.deadline);
    if (git === null || !isAbsolute(git.path)) return Promise.reject(new HostGitError("unavailable", "no git installation was found"));
    return new Promise((resolve, reject) => {
      if (executableIdentitySync(git.path) !== git.identity) return reject(new HostGitError("unavailable", "the selected git changed before launch"));
      const timeLeft = (): number => call.deadline === undefined ? timeoutMs : Math.min(timeoutMs, call.deadline - performance.now());
      if (timeLeft() <= 0) return reject(gitTimedOut());
      call.signal?.throwIfAborted();
      if (call.canLaunch && !call.canLaunch()) return reject(new HostGitError("authority-revoked", "Git launch authority was revoked"));
      const started = spawnHostGitIfWorkspaceFree(cwd, git.path, args, { cwd, env: programEnv(launchEnv(call), git), windowsHide: true,
        stdio: [call.stdinFd ?? "pipe", "pipe", "pipe"] }, call.deadline);
      if (started === "held") return reject(new HostGitError("held", "the workspace is held by a sandboxed command"));
      if (started === "no-folder") return reject(new HostGitError("unavailable", "the folder git would run in does not exist"));
      const child = started as ChildProcessByStdio<Writable | null, Readable, Readable>;
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let failure: HostGitError | undefined;
      let settled = false;
      let abandoning: NodeJS.Timeout | undefined;
      const hold = call.holdPreparedRef;
      const lock = hold && new AbortController();
      let preparedWork: Promise<void> | undefined;
      let releasing = false;
      const loseLock = (): void => {
        if (lock && !releasing) lock.abort(new HostGitError("terminated", "the prepared Git ref lock was lost"));
      };
      const settle = (how: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(abandoning);
        call.signal?.removeEventListener("abort", cancel);
        how();
      };
      const settleAfterPreparedWork = (how: () => void): void => {
        if (preparedWork) void preparedWork.then(() => settle(how));
        else settle(how);
      };
      // The call ends here even when the process never reports its end: a descendant that holds a pipe, or a process the kill did not
      // reach, would otherwise hold the caller, and with it the run's queue, for good.
      const abandon = (): void => {
        abandoning ??= setTimeout(() => {
          for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
          settleAfterPreparedWork(() => reject(failure ?? new HostGitError("terminated", "git ended and left its pipes open")));
        }, teardownMs);
      };
      const stop = (error: HostGitError): void => {
        if (failure) return;
        failure = error;
        loseLock();
        // The whole tree, within the bound that kill has of its own; then the wait for the pipes begins.
        void Promise.resolve().then(() => forceKillManagedChildProcess(child, `host git ${error.reason}`)).then(abandon, abandon);
      };
      const cancel = (): void => stop(new HostGitError("terminated", "the prepared Git ref lock was lost"));
      const timer = setTimeout(() => stop(gitTimedOut()), Math.ceil(timeLeft()));
      call.signal?.addEventListener("abort", cancel, { once: true });
      const collect = (into: Buffer[]) => (chunk: Buffer): void => {
        size += chunk.length;
        if (size > maxOutputBytes) stop(new HostGitError("output-limit", "git wrote more than the host reads"));
        else into.push(chunk);
      };
      const collectStdout = collect(out);
      child.stdout.on("data", (chunk: Buffer) => {
        collectStdout(chunk);
        if (hold && lock && !lock.signal.aborted && !preparedWork && Buffer.concat(out).toString("ascii") === "start: ok\nprepare: ok\n") {
          const release = (): void => {
            if (lock.signal.aborted) return;
            releasing = true;
            child.stdin?.end("abort\n");
          };
          preparedWork = Promise.resolve().then(() => hold(lock.signal)).then(release, release);
        }
      });
      child.stderr.on("data", collect(err));
      child.on("error", (error) => {
        loseLock();
        settleAfterPreparedWork(() => reject(new HostGitError("unavailable", error.message, { cause: error })));
      });
      child.on("exit", () => { loseLock(); abandon(); });
      child.on("close", (code) => {
        loseLock();
        settleAfterPreparedWork(() => {
          if (failure) reject(failure);
          else if (preparedWork && lock?.signal.aborted) reject(lock.signal.reason);
          else if (call.deadline !== undefined && timeLeft() <= 0) reject(gitTimedOut());
          // Ended by something other than the host: what it wrote is not a whole answer.
          else if (code === null) reject(new HostGitError("terminated", "git ended without an exit code"));
          else resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
        });
      });
      child.stdin?.on("error", () => undefined);
      if (call.holdPreparedRef) child.stdin?.write(call.stdin ?? "");
      else child.stdin?.end(call.stdin ?? "");
    });
  }

  async function run(cwd: string, args: readonly string[], call: HostGitCall = {}): Promise<HostGitResult> {
    const { code, stdout, stderr } = await raw(cwd, args, call);
    if (call.exact !== true) return { code, stdout: stdout.toString(call.exact === "latin1" ? "latin1" : "utf8"), stderr: stderr.toString("utf8") };
    try { return { code, stdout: STRICT_TEXT.decode(stdout), stderr: stderr.toString("utf8") }; } catch { throw new HostGitError("not-text", "git's answer holds a name that is no text"); }
  }

  async function drivers(cwd: string, worktree?: HostGitCall["worktree"], options: Pick<HostGitCall, "requiresFloor"> = {}): Promise<HostGitDrivers> {
    const unread = (): HostGitError => new HostGitError("unavailable", "git configuration could not be read");
    // Git writes a NUL-delimited scope before each NUL-delimited entry. The entry starts with its key and, after a line break, its
    // value, or the key alone where the configuration gives it none. Nothing configured is exit 1 with nothing written at all. Any
    // other failure is a configuration git itself does not take, and any other form is no answer. It is read byte for byte, each
    // byte one character here: a name is a file's bytes, and read as text first, one that is no text would come out as another. Git
    // matches the pattern in the C locale for the same reason: in a UTF-8 one, `.*` matches no name that is no text, and such a
    // driver would be left out of the answer and stay active.
    const listed = async (...args: string[]): Promise<{ scope: string; key: string; value: string | undefined }[]> => {
      const read = await raw(cwd, ["config", "--null", "--show-scope", ...args], { ...options, worktree, bytes: true });
      if (read.code === 1 && read.stdout.length === 0 && read.stderr.length === 0) return [];
      const bytes = read.stdout.toString("latin1");
      if (read.code !== 0 || !bytes.endsWith("\0")) throw unread();
      const fields = bytes.slice(0, -1).split("\0");
      if (fields.length % 2 !== 0) throw unread();
      const entries = [];
      for (let index = 0; index < fields.length; index += 2) {
        const scope = fields[index];
        const entry = fields[index + 1];
        if (!CONFIG_SCOPES.has(scope)) throw unread();
        const at = entry.indexOf("\n");
        entries.push(at < 0 ? { scope, key: entry, value: undefined } : { scope, key: entry.slice(0, at), value: entry.slice(at + 1) });
      }
      return entries;
    };
    // The name a key holds, as the text a `-c` entry carries; undefined for bytes that are no text. A leading byte order mark is
    // part of the name.
    const nameOf = (key: string): string | undefined => {
      try { return STRICT_TEXT.decode(Buffer.from(key.slice(key.indexOf(".") + 1, key.lastIndexOf(".")), "latin1")); } catch { return undefined; }
    };
    const filters = new Set<string>();
    const merges = new Set<string>();
    const names = new Map<string, string>();
    const named = await listed("--get-regexp", "^(filter|merge)\\..*\\.(clean|smudge|process|required|driver)$");
    for (const { key } of named) {
      // Git writes a section and a variable in lower case, and a name between them as the configuration spells it.
      if (!/^(filter|merge)\..*\.(clean|smudge|process|required|driver)$/su.test(key)) throw unread();
      const name = nameOf(key);
      // A name `-c` cannot carry would stay active.
      if (name === undefined || name === "" || /[=\n\r\0]/u.test(name)) throw new HostGitError("driver-name", "a configured driver name cannot be switched off");
      (key.startsWith("merge.") ? merges : filters).add(name);
      names.set(key, name);
    }
    // Asked of git as the boolean it reads there: a key with no value and a number other than 0 are true, an empty value is false, the
    // last one given decides, and a value that is neither fails the call. It answers for the very keys the first listing named, in
    // the same scopes and order, each with `true` or `false`: an answer that differs is of another configuration, or is none.
    const requiredFilters = new Set<string>();
    const required = await listed("--type=bool", "--get-regexp", "^filter\\..*\\.required$");
    const asked = named.filter(({ key }) => /^filter\..*\.required$/su.test(key));
    if (required.length !== asked.length || required.some(({ scope, key, value }, index) =>
      scope !== asked[index].scope || key !== asked[index].key || (value !== "true" && value !== "false"))) throw unread();
    for (const { key, value } of required) {
      const name = names.get(key) as string;
      if (value === "true") requiredFilters.add(name);
      else requiredFilters.delete(name);
    }
    const effective = new Map(named.map(entry => [entry.key, entry]));
    const stockSystemLfs = process.platform === "win32" && requiredFilters.has("lfs")
      && effective.get("filter.lfs.required")?.scope === "system"
      && STOCK_LFS_COMMANDS.every(([key, value]) => {
        const entry = effective.get(key);
        return entry?.scope === "system" && entry.value === value;
      });
    return {
      config: [
        ...[...filters].flatMap(name => ["clean=", "smudge=", "process=", "required=false"].flatMap(field => ["-c", `filter.${name}.${field}`])),
        // A custom merge driver never runs: its replacement reports a conflict, which the join gate shows.
        ...[...merges].flatMap(name => ["-c", `merge.${name}.driver=exit 1`]),
      ],
      requiredFilters: [...requiredFilters],
      ...stockSystemLfs ? { stockSystemLfs: true } : {},
    };
  }

  return { run, drivers, floorHolds: () => resolver(true)(async git => git !== null && isAbsolute(git.path)
    && await floorHoldsOn(git, base) && executableIdentitySync(git.path) === git.identity).catch(() => false) };
}

const floorProbes = new Map<string, Promise<boolean>>();
let unprovenLogged = false;

/**
 * Whether the host floor keeps every event `HOOK_EVENTS` lists from running a configured hook on `git`, the program a call starts, asked
 * once per executable identity. In a scratch repository, through the same calls every host git process makes, a hook is
 * configured ahead of the floor and run: one for an event the floor leaves alone must run, or nothing tells whether one ran at all,
 * and none for a listed event may. Anything else, a failed call or a timeout among them, is no. Only an answer the probe finished with
 * is kept: a scratch folder that cannot be made or taken away decides nothing.
 */
function floorHoldsOn(git: HostGitProgram, env: NodeJS.ProcessEnv, deadline?: number): Promise<boolean> {
  checkDeadline(deadline);
  const key = `${git.path}\0${git.identity}`;
  const known = floorProbes.get(key);
  if (known !== undefined) return known;
  let scratch: string;
  try { scratch = mkdtempSync(join(tmpdir(), "ave-git-floor-")); } catch { return Promise.resolve(false); }
  // A cold-cache probe shares the caller's deadline.
  // A probe that did not finish, held or timed out among them, answers no and is asked again next time.
  const verdict: Promise<boolean> = probeFloor(createHostGit({ env, resolve: use => use(git) }), scratch, deadline).catch(() => {
    if (floorProbes.get(key) === verdict) floorProbes.delete(key);
    return false;
  });
  floorProbes.set(key, verdict);
  void verdict.then(() => removeScratch(scratch));
  return verdict;
}

async function probeFloor(git: HostGit, scratch: string, deadline?: number): Promise<boolean> {
  const options = { isolated: true, deadline };
  const version = await git.run(scratch, ["--version"], options);
  if (version.code !== 0 || (await git.run(scratch, ["init", "-q"], options)).code !== 0) return false;
  const marker = join(scratch, "ran");
  const quoted = `'${marker.split("\\").join("/").split("'").join("'\\''")}'`;
  const hooked = async (event: string, exit: number, unlisted: string[] = []): Promise<number> => (await git.run(scratch, ["hook", "run", ...unlisted, "--ignore-missing", event], {
    ...options, drivers: ["-c", `hook.ave-floor-probe.event=${event}`, "-c", `hook.ave-floor-probe.command=echo ran >> ${quoted}; exit ${exit}`],
  })).code;
  if (await hooked("ave-floor-probe", 0, ["--allow-unknown-hook-name"]) !== 0 || !existsSync(marker)) return false;
  rmSync(marker);
  for (const event of HOOK_EVENTS) if (await hooked(event, 3) !== 0 || existsSync(marker)) return false;
  const { major = 0, minor = 0 } = parseGitVersion(version.stdout) ?? {};
  if (!unprovenLogged && (major > HOOK_EVENTS_VALIDATED[0] || (major === HOOK_EVENTS_VALIDATED[0] && minor > HOOK_EVENTS_VALIDATED[1]))) {
    unprovenLogged = true;
    log.warn("git %s is newer than %s, the release the hook events were listed from: an event added since is not switched off", version.stdout.trim(), HOOK_EVENTS_VALIDATED.join("."));
  }
  return true;
}

const SCRATCH_RETRIES = 3;
const SCRATCH_RETRY_MS = 2_000;

/** Takes the probe's scratch folder away, again later while a process still holds it. */
function removeScratch(scratch: string, attempt = 0): void {
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch (error) {
    if (attempt === 0) log.warn("the git floor probe's scratch folder could not be removed yet: %s", String(error));
    if (attempt < SCRATCH_RETRIES) setTimeout(() => removeScratch(scratch, attempt + 1), SCRATCH_RETRY_MS * (attempt + 1)).unref();
  }
}

export const REMOTE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
export const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
export const SIGN_IN_FAILURE = /authentication failed|could not read (?:username|password)|permission denied|could not read from remote|terminal prompts disabled|refusing to prompt for credentials|cannot prompt|unable to get (?:username|password)|\b(?:401|403)\b/iu;
const REWRITE_KEYS = "^url\\..*\\.(insteadof|pushinsteadof)$";
const REWRITE_KEY = new RegExp(REWRITE_KEYS, "u");

type PushRemoteCode = "remote-not-configured" | "output-remote-local-unsupported" | "push-url-unverified";
type PushCode = PushRemoteCode | "push-url-changed" | "push-ref-changed"
  | "push-authentication" | "push-non-fast-forward" | "push-failed" | "output-execution-interrupted";

interface PushBinding { remote: string; url: string; ref: string; sha: string }
interface PushOutcome { status: "done" | "failed"; detail: string }

export function isWorkflowPush(decl: RequestedOutputDecl): boolean {
  return decl.owner === "host" && decl.ownerId === "host:git" && decl.toolName === "git_push";
}

/** A call that may reach a remote: the user's own sign-in, https and ssh only, no prompt, and a git whose hooks the host switched off for certain. */
export function remoteGitCall(timeoutMs: number = TOOL_TIMEOUT_POLICY.stageWorkspaceGitMs): HostGitCall {
  return { [WORKFLOW_PUSH]: true, exact: true, bytes: true, requiresFloor: true, deadline: performance.now() + timeoutMs };
}

export function withoutUrlSecrets(url: string): string {
  // Keep the original spelling. Git compares rewrite prefixes against that exact spelling.
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@?#]*)@/iu, (_match, scheme: string, userInfo: string) =>
    scheme.toLowerCase() === "ssh://" ? `${scheme}${userInfo.split(":", 1)[0]}@` : scheme);
}

function validatePushUrl(raw: string): { url: string } | { code: PushRemoteCode } {
  if (/^file:/iu.test(raw) || (process.platform === "win32" && /^[a-z]:/iu.test(raw))
    || /^[/\\]/u.test(raw) || !/^[^:/\\]+:/u.test(raw)) {
    return { code: "output-remote-local-unsupported" };
  }
  const url = withoutUrlSecrets(raw);
  if (!hasControlChars(url) && !hasInvisibleOrReorderingChars(url) && !url.startsWith("-") && !/[?#\\]/u.test(url)) {
    if (/^(?:https|ssh):\/\//iu.test(url)) {
      if (URL.canParse(url) && new URL(url).hostname) return { url };
    } else if (!url.includes("://") && /^(?:[^@/:]+@)?(?:\[[\da-f:]+\]|[^/:]+):[^:]/iu.test(url)) {
      return { url };
    }
  }
  return { code: "remote-not-configured" };
}

function pushRefOf(runId: string): string {
  return `refs/heads/${runBranch(runId)}`;
}

export async function readRemoteUrl(git: HostGit, cwd: string, remote: string, call: HostGitCall, use: "push" | "fetch" = "push"): Promise<
  { url: string } | { code: PushRemoteCode }
> {
  try {
    const resolved = await git.run(cwd, ["remote", "get-url", ...use === "push" ? ["--push"] : [], "--all", remote], call);
    if (resolved.code !== 0) {
      const listed = await git.run(cwd, ["remote"], call);
      return { code: listed.code === 0 && listed.stderr === "" && !listed.stdout.split("\n").includes(remote)
        ? "remote-not-configured" : "push-url-unverified" };
    }
    const raw = resolved.stdout.slice(0, -1).split("\n");
    if (resolved.stderr !== "" || !resolved.stdout.endsWith("\n")) return { code: "push-url-unverified" };
    if (raw.length !== 1) return { code: "remote-not-configured" };
    return validatePushUrl(raw[0]);
  } catch { return { code: "push-url-unverified" }; }
}

function configRecords(result: HostGitResult): string[] | undefined {
  if (result.stderr !== "") return;
  if (result.code === 1 && result.stdout === "") return [];
  if (result.code === 0 && result.stdout.endsWith("\0")) return result.stdout.slice(0, -1).split("\0");
}

async function pushConfigMatches(git: HostGit, cwd: string, url: string, call: HostGitCall): Promise<boolean> {
  try {
    const keys = `${REWRITE_KEYS}|^remote\\.${escapeRegExp(url)}\\.`;
    const rules = configRecords(await git.run(cwd, ["config", "--includes", "--null", "--get-regexp", keys], call));
    // NUL records preserve leading spaces and multiline values when matching literal rewrite prefixes.
    if (!rules?.every(record => {
      const boundary = record.indexOf("\n");
      return boundary !== -1 && REWRITE_KEY.test(record.slice(0, boundary)) && !url.startsWith(record.slice(boundary + 1));
    })) return false;
    if (!/^https:/iu.test(url)) return true;
    for (const [key, value] of Object.entries(HTTPS_PUSH_BOOLEAN_CONFIG)) {
      const effective = configRecords(await git.run(cwd,
        ["config", "--includes", "--null", "--type=bool", "--get-urlmatch", key, url], call));
      if (effective?.length !== 1 || effective[0] !== value) return false;
    }
    const effective = configRecords(await git.run(cwd, ["config", "--includes", "--null", "--get-urlmatch", "http", url], call));
    const hardened = new Map(Object.entries(HTTPS_PUSH_CONFIG));
    if (!effective) return false;
    for (const record of effective) {
      const boundary = record.indexOf("\n");
      const key = boundary < 0 ? record : record.slice(0, boundary);
      if (!key.startsWith("http.")) return false;
      if (hardened.has(key)) {
        if (boundary < 0 || hardened.get(key) !== record.slice(boundary + 1)) return false;
        hardened.delete(key);
      }
    }
    return hardened.size === 0;
  } catch { return false; }
}

async function readPushCommit(git: HostGit, cwd: string, ref: string, call: HostGitCall): Promise<string | undefined> {
  const found = await git.run(cwd, ["for-each-ref", "--format=%(objecttype) %(objectname) %(refname) %(symref)", ref], call);
  const sha = found.stdout.split(" ")[1];
  if (found.code === 0 && found.stderr === "" && COMMIT_ID.test(sha) && found.stdout === `commit ${sha} ${ref} \n`) return sha;
}

export async function configuredWorkflowPush(git: HostGit, cwd: string, runId: string, raw: unknown): Promise<
  { binding: PushBinding } | { code: "remote-not-configured" | "output-remote-local-unsupported" }
> {
  const refused = { code: "remote-not-configured" } as const;
  if (!isPlainRecord(raw) || !hasExactKeys(raw, ["remote"]) || typeof raw.remote !== "string" || !REMOTE_NAME.test(raw.remote)) return refused;
  const { remote } = raw;
  const call = remoteGitCall();
  try {
    const resolved = await readRemoteUrl(git, cwd, remote, call);
    if ("code" in resolved) return resolved.code === "output-remote-local-unsupported" ? { code: resolved.code } : refused;
    const { url } = resolved;
    const ref = pushRefOf(runId);
    const sha = await readPushCommit(git, cwd, ref, call);
    if (!sha || !await pushConfigMatches(git, cwd, url, call)) return refused;
    return { binding: { remote, url, ref, sha } };
  } catch { return refused; }
}

export function pushHost(url: string): string {
  if (url.includes("://")) {
    try { return new URL(url).hostname; } catch { return ""; }
  }
  return url.match(/^(?:[^@/:]+@)?(\[[\da-f:]+\]|[^/:]+):/iu)?.[1] ?? "";
}

export function workflowPushBinding(runId: string, args: Record<string, unknown>): PushBinding | { code: PushRemoteCode } {
  const { remote, url, ref, sha } = args;
  if (typeof remote !== "string" || !REMOTE_NAME.test(remote) || typeof url !== "string"
    || ref !== pushRefOf(runId) || typeof sha !== "string" || !COMMIT_ID.test(sha)) return { code: "remote-not-configured" };
  const approved = validatePushUrl(url);
  if ("code" in approved) return approved;
  if (approved.url !== url || !hasExactKeys(args, ["remote", "url", "ref", "sha"])) return { code: "remote-not-configured" };
  return { remote, url, ref, sha };
}

export async function executeWorkflowPush(
  git: HostGit, cwd: string | undefined, runId: string, args: Record<string, unknown>, canExecute: () => boolean, authority: AbortSignal,
  refreshAuthority?: () => Promise<boolean>,
): Promise<PushOutcome> {
  const failure = (code: PushCode): PushOutcome => ({ status: "failed", detail: code });
  if (!cwd) return failure("remote-not-configured");
  const binding = workflowPushBinding(runId, args);
  if ("code" in binding) return failure(binding.code);
  const { remote, url, ref, sha } = binding;
  const call = remoteGitCall();
  let outcome = failure("push-ref-changed");
  let lockSignal: AbortSignal | undefined;
  try {
    // Hold the run ref through transport. The source SHA also binds what Git reads if the lock exits before the host observes it.
    const locked = await git.run(cwd, ["update-ref", "--stdin"], {
      ...call, stdin: `start\noption no-deref\nverify ${ref} ${sha}\nprepare\n`,
      holdPreparedRef: async signal => {
        lockSignal = signal;
        const lockedCall = { ...call, signal };
        try {
          if (await readPushCommit(git, cwd, ref, lockedCall) !== sha) return;
          const resolved = await readRemoteUrl(git, cwd, remote, lockedCall);
          if ("code" in resolved) { outcome = failure(resolved.code); return; }
          if (resolved.url !== url) { outcome = failure("push-url-changed"); return; }
          if (!await pushConfigMatches(git, cwd, url, lockedCall)) {
            outcome = failure("push-url-unverified"); return;
          }
          signal.throwIfAborted();
          if (!canExecute()) { outcome = failure("output-execution-interrupted"); return; }
          // The launcher checks both the ref lock and the run's authority as it starts the process, on every launch attempt.
          const pushed = await git.run(cwd, ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--no-signed", url, `${sha}:${ref}`],
            { ...lockedCall, signal: AbortSignal.any([signal, authority]), refreshLaunch: refreshAuthority, canLaunch: canExecute });
          // Only known diagnostic phrases are retained. A credential helper can write arbitrary secrets to either pipe.
          const authMessage = pushed.stderr.match(SIGN_IN_FAILURE)?.[0];
          const exit = pushed.code === 0 ? "ok"
            : authMessage ? { code: "push-authentication", message: authMessage }
              : /non-fast-forward|fetch first/iu.test(pushed.stdout) ? "push-non-fast-forward" : "push-failed";
          outcome = { status: pushed.code === 0 ? "done" : "failed",
            detail: canonicalWorkflowJson({ remote, host: pushHost(url).slice(0, 2048), branch: ref.slice("refs/heads/".length), sha, exit }) };
        } catch (error) {
          outcome = failure(!canExecute() || (error instanceof HostGitError && error.reason === "authority-revoked") || authority.aborted && !signal.aborted
            ? "output-execution-interrupted" : "push-failed");
        }
      },
    });
    if (locked.code !== 0 && outcome.detail === "push-ref-changed") {
      const resolved = await readRemoteUrl(git, cwd, remote, call);
      if ("code" in resolved) return failure(resolved.code);
    }
  } catch { /* The ref was not verified, or the outcome was already classified by the attempt. */ }
  return lockSignal?.aborted ? failure("push-ref-changed") : outcome;
}
