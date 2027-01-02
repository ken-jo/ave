/**
 * The search path of the person's own programs. A desktop start gives the application only the system folders, so a program from a package
 * manager or a version manager works in the person's terminal and is missing for everything Ave starts. As editors do, Ave asks the login
 * shell once and takes its PATH, nothing else. `process.env.PATH` stays the one place every child start and program look-up reads.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { posix } from "node:path";
import { createLogger } from "../lib/logger.js";
import { buildUserTerminalEnv } from "../tools/safe-env.js";
import { forceKillManagedChildProcess, spawnManaged } from "./managed-child-processes.js";

const log = createLogger("ave");

/** From the start of the application on: commands, servers and hooks wait this long at most, then the fallback holds. */
const WAIT_MS = 3_000;
/** A slower shell may still answer until here; then it is stopped. */
const STOP_MS = 10_000;
const MAX_OUTPUT = 1024 * 1024;

/** The folders a desktop start has. Any other one in PATH came from a shell, and that PATH stays as it is. */
const DESKTOP_FOLDERS: Partial<Record<NodeJS.Platform, ReadonlySet<string>>> = {
  darwin: new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]),
  linux: new Set(["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin", "/usr/local/games", "/usr/games", "/snap/bin"]),
};
const PACKAGE_MANAGER_FOLDERS = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"];

/** An empty or relative entry means the folder a command runs in, where a project could place a program. */
function absoluteFolders(searchPath: string): string[] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a folder name with a line break or NUL is no entry
  return searchPath.split(":").filter((entry) => posix.isAbsolute(entry) && !/[\0-\x1f]/u.test(entry));
}

/** What the system and its package managers add to every shell, read without running one. */
function systemProgramFolders(): string[] {
  const read = (file: string): string[] => {
    try { return absoluteFolders(readFileSync(file, "utf8").split(/\r?\n/u).join(":")); } catch { return []; }
  };
  let added: string[] = [];
  try { added = readdirSync("/etc/paths.d").sort().flatMap((name) => read(`/etc/paths.d/${name}`)); } catch { /* Only macOS has it. */ }
  return [...read("/etc/paths"), ...added, ...PACKAGE_MANAGER_FOLDERS].filter((folder) => existsSync(folder));
}

async function askLoginShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, stopMs: number): Promise<string[]> {
  const shell = env.SHELL && posix.isAbsolute(env.SHELL) ? env.SHELL : userInfo().shell;
  if (!shell) throw new Error("the account has no login shell");
  // Start-up files print what they like, so the answer stands between marks. Programs by full path read the same in every shell.
  const mark = randomUUID();
  const question = `/bin/echo ${mark}; /usr/bin/printenv PATH; /bin/echo ${mark}`;
  // The C shells accept `-l` only alone. Version managers write to the files of interactive shells, hence `-i`.
  const args = /\/t?csh$/u.test(shell) ? ["-ic", question] : ["-i", "-l", "-c", question];
  // Never a project folder: a start-up file may read settings from the folder it runs in.
  const child = spawnManaged(shell, args, {
    cwd: env.HOME || "/", env: buildUserTerminalEnv({ TERM: "dumb" }, env, platform), stdio: ["ignore", "pipe", "ignore"],
  }, { label: "login-shell-search-path", requireProcessGroupReaper: false });
  const stop = (): void => {
    child.stdout?.destroy();
    if (child.pid !== undefined) void forceKillManagedChildProcess(child, "the login shell did not end in time");
  };
  const deadline = setTimeout(stop, stopMs);
  child.once("exit", () => clearTimeout(deadline));
  return new Promise((resolve, reject) => {
    let output = "";
    child.once("error", (error) => { clearTimeout(deadline); reject(error); });
    child.once("close", () => reject(new Error("the login shell gave no search path")));
    child.stdout?.setEncoding("utf8").on("data", (text: string) => {
      output += text;
      const answer = output.split(`${mark}\n`);
      if (answer.length > 2) {
        const folders = absoluteFolders((answer[1] ?? "").trimEnd());
        if (folders.length > 0) resolve(folders);
        child.stdout?.destroy();
      } else if (output.length > MAX_OUTPUT) stop();
    });
  });
}

let pending: Promise<void> | undefined;
let launchPath: { PATH: string } | undefined;

/** Settles once PATH is the person's or the fallback; undefined when there is nothing to wait for. */
export const programSearchPathPending = (): Promise<void> | undefined => pending;

/** The person's own terminal gets the PATH the application was started with; its shell completes it itself. */
export const launchSearchPath = (): { PATH?: string } => launchPath ?? {};

/**
 * A desktop start on macOS names no character set either, and tools then count and cut bytes: half a Korean character. Only LC_CTYPE, which
 * decides about characters alone: LANG would also change the language of messages and the order of sorting.
 */
export function completeCharacterSet(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): void {
  if (platform === "darwin" && !env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LC_CTYPE = "en_US.UTF-8";
}

/** Starts the question and returns at once. macOS and Linux desktop starts only. */
export function completeProgramSearchPath({ env = process.env, platform = process.platform, fallback = systemProgramFolders, waitMs = WAIT_MS, stopMs = STOP_MS }: {
  env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; fallback?: () => string[]; waitMs?: number; stopMs?: number;
} = {}): void {
  const launch = env.PATH ?? "";
  const desktop = DESKTOP_FOLDERS[platform];
  if (!desktop || !launch.split(":").every((entry) => entry === "" || desktop.has(entry))) return;
  launchPath = { PATH: launch };
  const since = Date.now();
  let waiting = true;
  pending = new Promise((resolve) => {
    const adopt = (folders: string[], source: string): void => {
      clearTimeout(timer);
      env.PATH = [...new Set(folders)].join(":");
      if (waiting) pending = undefined;
      waiting = false;
      resolve();
      // The source and the time only: folder names are the person's.
      log.info({ source, ms: Date.now() - since }, "program search path completed");
    };
    // Only ever adds: the system's own programs stay in front of folders nobody put in an order.
    const fallBack = (): void => { if (waiting) adopt([...absoluteFolders(launch), ...fallback()], "system folders"); };
    const timer = setTimeout(fallBack, waitMs);
    askLoginShell(env, platform, stopMs).then((folders) => adopt([...folders, ...absoluteFolders(launch)], "login shell"), fallBack);
  });
}
