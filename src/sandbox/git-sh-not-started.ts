import { join } from "node:path";
import { readStableRegularFileUtf8 } from "../lib/stable-regular-file.js";

const MAX_TRACE_BYTES = 1024 * 1024;
/** Windows ends a program of Git's sh runtime with 0xC0000142 in the container. Git reports the low byte of an exit code. */
const SH_NOT_STARTED = 0xC0000142 & 0xFF;

/** Lets git record the programs it starts in the run's private folder, which is removed with the run. A target of the person's own stays. */
export function gitChildTrace(home: string, host: Readonly<NodeJS.ProcessEnv> = process.env): { readonly file: string; readonly env: Record<string, string> } | undefined {
  if (Object.entries(host).some(([name, value]) => value && name.toUpperCase() === "GIT_TRACE2_EVENT")) return undefined;
  const file = join(home, ".git-children.jsonl");
  return { file, env: { GIT_TRACE2_EVENT: file } };
}

type Child = { needsSh: boolean; remote: boolean; code?: number; remoteStarted?: true };

/** Whether a git command failed after the sh it needed did not start: for a hook, for a command that is a script
 * (`git submodule`), or for the other side of a local repository. */
export function gitFailedWithoutSh(trace: string): boolean {
  const children = new Map<string, Map<number, Child>>();
  for (const line of trace.split("\n")) {
    if (!/^\{"event":"(?:child_start|child_exit|cmd_name|exit)"/u.test(line)) continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const { sid, child_id: id, code } = event;
    if (typeof sid !== "string") continue;
    const own = children.get(sid);
    if (event.event === "child_start" && typeof id === "number") {
      const command: unknown = Array.isArray(event.argv) ? event.argv[0] : undefined;
      const child: Child = { needsSh: event.child_class === "hook" || event.child_class === "dashed",
        remote: event.child_class === "transport/file" && event.use_shell === true && typeof command === "string" && /^git-(?:upload|receive)-pack '/u.test(command) };
      if (own === undefined) children.set(sid, new Map([[id, child]])); else own.set(id, child);
    } else if (event.event === "child_exit" && typeof id === "number" && typeof code === "number") {
      const child = own?.get(id);
      if (child !== undefined) child.code = code;
    } else if (event.event === "cmd_name" && (event.name === "upload-pack" || event.name === "receive-pack")) {
      // sh ran: the other side is a git of its own and names itself below the one that asked for it.
      for (const child of children.get(sid.slice(0, sid.lastIndexOf("/")))?.values() ?? []) if (child.remote) child.remoteStarted = true;
    } else if (event.event === "exit" && typeof code === "number" && code !== 0) {
      for (const child of own?.values() ?? []) {
        if (child.needsSh && child.code === SH_NOT_STARTED) return true;
        // Git gives up on a silent other side without waiting for its exit code.
        if (child.remote && child.remoteStarted === undefined && (child.code === undefined || child.code === SH_NOT_STARTED)) return true;
      }
    }
  }
  return false;
}

/** Reads the record of a failed command while the run's folder still exists. Only the answer leaves it: it holds arguments and addresses. */
export function gitShNotStarted(file: string | undefined, exitCode: number | null): boolean {
  if (file === undefined || exitCode === null || exitCode === 0) return false;
  try {
    const trace = readStableRegularFileUtf8(file, MAX_TRACE_BYTES, "git child record");
    return trace !== null && gitFailedWithoutSh(trace);
  } catch {
    return false; // A record that is too large, replaced or still written to says nothing.
  }
}
