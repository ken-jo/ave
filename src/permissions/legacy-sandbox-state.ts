import { homedir } from "node:os";
import { win32 } from "node:path";

const isDrivePath = (value: string | undefined): value is string => value !== undefined && /^[A-Za-z]:\\/u.test(value);

/** The host's per-user and machine state bases. Undefined when either is missing or is not a drive path. */
function legacySandboxStateBases(env: NodeJS.ProcessEnv): { LOCALAPPDATA: string; ProgramData: string } | undefined {
  const { LOCALAPPDATA: local, ProgramData: programData } = env;
  return isDrivePath(local) && isDrivePath(programData) ? { LOCALAPPDATA: local, ProgramData: programData } : undefined;
}

/** Upgrades can leave the per-user ledger, its default profile location, and the machine store on disk. */
export function legacySandboxStatePaths(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] | undefined {
  const bases = legacySandboxStateBases(env);
  if (bases === undefined) return undefined;
  return [...new Set([bases.LOCALAPPDATA, win32.join(home, "AppData", "Local"), bases.ProgramData]
    .map((base) => win32.join(base, "sandbox-runtime")))];
}

/** Refuse to start the retired helper against legacy Windows sandbox state. */
export function refuseLegacySandboxHelper(executable: string): void {
  if (process.platform === "win32" && win32.basename(executable).toLowerCase() === "srt-win.exe") {
    throw Object.assign(new Error("Windows sandbox helper integrity verification failed"), { code: "srt-win-integrity-mismatch" });
  }
}
