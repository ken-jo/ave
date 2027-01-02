import { lstatSync, statSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { readStableRegularFileUtf8 } from "../lib/stable-regular-file.js";

const MAX_TRACE_BYTES = 256 * 1024;
/** Windows ends a program of Git's sh runtime with 0xC0000142 in the container. Git reports the low byte of an exit code. */
const SH_NOT_STARTED = 0xC0000142 & 0xFF;

/** Lets git record the programs it starts in the run's private folder, which is removed with the run. A target of the person's own stays. */
export function gitChildTrace(home: string, host: Readonly<NodeJS.ProcessEnv> = process.env): { readonly file: string; readonly env: Record<string, string> } | undefined {
  if (Object.entries(host).some(([name, value]) => value && name.toUpperCase() === "GIT_TRACE2_EVENT")) return undefined;
  const file = join(home, ".git-children.jsonl");
  return { file, env: { GIT_TRACE2_EVENT: file, GIT_TRACE2_ENV_VARS: "PATH" } };
}

/** `proven` where git's record leaves no other cause, `probable` where only an exit code speaks: a program of another kind may return it too.
 * `ssh` where git looked for its own ssh, which needs the same runtime as sh.
 * `sign-in` where git needed a sign-in for a server and had none, because no credential helper could answer: git starts each of them through sh. */
export type GitWithoutSh = "proven" | "probable" | "ssh" | "sign-in";

const CAUSE: Readonly<Record<GitWithoutSh, string>> = {
  proven: "sandboxPolicy.gitNeedsSh",
  probable: "sandboxPolicy.gitProbablyNeedsSh",
  ssh: "sandboxPolicy.gitNeedsSsh",
  "sign-in": "sandboxPolicy.gitNeedsSavedSignIn",
};

/** The messages for the model: the cause, and the way that is open. Git that lacks its sign-in goes to the same tool outside the isolation (owner decision 2027-01-03). */
export function gitWithoutShText(kind: GitWithoutSh, attended: boolean, hostOpen: boolean): readonly [cause: string, way: string] {
  return [CAUSE[kind], kind === "ssh" || kind === "sign-in"
    ? hostOpen ? "sandboxPolicy.gitSignInOnHost" : "sandboxPolicy.gitSignInUnavailable"
    : attended ? "sandboxPolicy.gitShThroughBash" : "sandboxPolicy.gitShNobodyThere"];
}

type Child = { needsSh: GitWithoutSh | undefined; remote: boolean; ssh: boolean; credential: boolean; code?: number; remoteStarted?: true };

/** Git's own last words when it has no sign-in to send. One that the server refused ends with other words. Git marks neither for translation. */
function endedWithoutSignIn({ fmt, msg }: Record<string, unknown>): boolean {
  return fmt === "unable to get password from user" || fmt === "could not read %s%s" && typeof msg === "string" && /^could not read (?:Username|Password) for '/u.test(msg);
}

/** Whether the bare `ssh` git looks for is a program of Git's sh runtime. `gitPath` comes from the run, so no folder is looked at
 * that neither `hostPath` names nor the Git installation in it adds. Anything else before the first ssh leaves the answer open: false.
 * Unless MSYSTEM is set, git puts the `bin` of its home and its own folders before the PATH it got. The run can write to that `bin`, so it is passed over only as `absentFolder`, when it does not exist. */
export function findsSshOfGitRuntime(gitPath: string, hostPath: string, isFile: (path: string) => boolean, absentFolder?: string): boolean {
  const folders = (path: string): string[] => path.split(";").filter(Boolean).map(folder => win32.normalize(folder).replace(/\\+$/u, "").toLowerCase());
  const known = new Set(folders(hostPath).flatMap(folder => {
    const root = /^(.+)\\(?:cmd|(?:ucrt64|mingw64|clangarm64)\\bin)$/u.exec(folder)?.[1];
    return root === undefined ? [folder] : [folder, `${root}\\usr\\bin`,
      ...["ucrt64", "mingw64", "clangarm64"].flatMap(prefix => [`${root}\\${prefix}\\bin`, `${root}\\${prefix}\\libexec\\git-core`])];
  }));
  // Each folder once: the run writes this PATH and could repeat one without end.
  for (const folder of new Set(folders(gitPath))) {
    if (folder === absentFolder?.toLowerCase()) continue;
    if (!/^[a-z]:\\/u.test(folder) || !known.has(folder)) return false;
    if (isFile(`${folder}\\ssh.exe`)) return isFile(`${folder}\\msys-2.0.dll`);
    if (isFile(`${folder}\\ssh`)) return false;
  }
  return false;
}

/** Whether a git command failed after the sh it needed did not start: for the other side of a local repository or for
 * `git submodule`, which is an sh script, and probably for a hook or another script.
 * A missing sign-in needs git's own words: a helper that did not start says nothing where a sign-in came another way. It counts without a helper
 * too, as the isolation does not show the person's own git settings, which may name one. A helper that ran and knew no sign-in says nothing.
 * `sshNeedsRuntime` answers for the PATH git recorded. An ssh the person named, or one that starts there, says nothing. */
export function gitFailedWithoutSh(trace: string, sshNeedsRuntime: (gitPath: string) => boolean = () => false): GitWithoutSh | undefined {
  let found: GitWithoutSh | undefined;
  const children = new Map<string, Map<number, Child>>();
  const paths = new Map<string, string>();
  const sshPaths = new Set<string>();
  const withoutSignIn = new Set<string>();
  let signIn = false;
  for (const line of trace.split("\n")) {
    if (!/^\{"event":"(?:child_start|child_exit|cmd_name|def_param|error|exit)"/u.test(line)) continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const { sid, child_id: id, code } = event;
    if (typeof sid !== "string") continue;
    const own = children.get(sid);
    if (event.event === "child_start" && typeof id === "number") {
      const command: unknown = Array.isArray(event.argv) ? event.argv[0] : undefined;
      const child: Child = { needsSh: event.child_class === "dashed" && command === "git-submodule" ? "proven"
        : event.child_class === "hook" || event.child_class === "dashed" ? "probable" : undefined,
        remote: event.child_class === "transport/file" && event.use_shell === true && typeof command === "string" && /^git-(?:upload|receive)-pack '/u.test(command),
        ssh: event.child_class === "transport/ssh" && event.use_shell === false && command === "ssh",
        credential: event.child_class === "?" && event.use_shell === true && typeof command === "string" && command.endsWith(" get") };
      if (own === undefined) children.set(sid, new Map([[id, child]])); else own.set(id, child);
    } else if (event.event === "def_param" && event.param === "PATH" && typeof event.value === "string") {
      paths.set(sid, event.value);
    } else if (event.event === "error" && endedWithoutSignIn(event)) {
      withoutSignIn.add(sid);
    } else if (event.event === "child_exit" && typeof id === "number" && typeof code === "number") {
      const child = own?.get(id);
      if (child !== undefined) child.code = code;
    } else if (event.event === "cmd_name" && (event.name === "upload-pack" || event.name === "receive-pack")) {
      // sh ran: the other side is a git of its own and names itself below the one that asked for it.
      for (const child of children.get(sid.slice(0, sid.lastIndexOf("/")))?.values() ?? []) if (child.remote) child.remoteStarted = true;
    } else if (event.event === "exit" && typeof code === "number" && code !== 0) {
      if (withoutSignIn.has(sid) && [...own?.values() ?? []].every(child => !child.credential || child.code === SH_NOT_STARTED)) signIn = true;
      for (const child of own?.values() ?? []) {
        // Git gives up on a silent other side without waiting for its exit code.
        if (child.remote && child.remoteStarted === undefined && (child.code === undefined || child.code === SH_NOT_STARTED)) return "proven";
        const gitPath = paths.get(sid);
        if (child.ssh && gitPath !== undefined && (child.code === undefined || child.code === SH_NOT_STARTED)) sshPaths.add(gitPath);
        if (child.needsSh === undefined || child.code !== SH_NOT_STARTED) continue;
        if (child.needsSh === "proven") return "proven";
        found = "probable";
      }
      children.delete(sid); // A process ends once.
    }
  }
  const [sshPath] = sshPaths;
  return sshPaths.size === 1 && sshPath !== undefined && sshNeedsRuntime(sshPath) ? "ssh" : signIn ? "sign-in" : found;
}

/** Reads the record of a failed command while the run's folder still exists. Only the answer leaves it: it holds arguments and addresses. */
export function gitShNotStarted(file: string | undefined, exitCode: number | null, hostPath = ""): GitWithoutSh | undefined {
  if (file === undefined || exitCode === null || exitCode === 0) return undefined;
  try {
    const trace = readStableRegularFileUtf8(file, MAX_TRACE_BYTES, "git child record");
    const homeBin = join(dirname(file), "bin");
    return trace === null ? undefined : gitFailedWithoutSh(trace,
      gitPath => findsSshOfGitRuntime(gitPath, hostPath, path => statSync(path, { throwIfNoEntry: false })?.isFile() === true,
        lstatSync(homeBin, { throwIfNoEntry: false }) === undefined ? homeBin : undefined));
  } catch {
    return undefined; // A record that is too large, replaced or still written to says nothing.
  }
}
