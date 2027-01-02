import type * as ChildProcess from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";

const HELPER = "ave-path-kind.exe";
const launches: string[] = [];

/**
 * Pass-through child_process that records each launch of the native path helper by its first argument.
 * Worker-thread launches are not counted (for example, repository inspection if a verified Windows Git is ever added).
 */
export function countingChildProcess(actual: typeof ChildProcess, onLaunch?: (verb: string) => void): typeof ChildProcess {
  const counted = <F extends (...args: never[]) => unknown>(launch: F): F => {
    const wrapped = ((...args: Parameters<F>) => {
      const [file, argv] = args as unknown as [unknown, unknown];
      if (typeof file === "string" && basename(file).toLowerCase() === HELPER) {
        const first = Array.isArray(argv) && typeof argv[0] === "string" ? argv[0] : "";
        const verb = /^[A-Za-z]:$/u.test(first) ? "<drive>" : first;
        launches.push(verb);
        onLaunch?.(verb);
      }
      return launch(...args);
    }) as F;
    const custom = (launch as { [promisify.custom]?: unknown })[promisify.custom];
    if (typeof custom === "function") Object.assign(wrapped, { [promisify.custom]: counted(custom as (...args: never[]) => unknown) });
    return wrapped;
  };
  const overrides = {
    execFile: counted(actual.execFile),
    execFileSync: counted(actual.execFileSync),
    spawn: counted(actual.spawn),
    spawnSync: counted(actual.spawnSync),
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } } as typeof ChildProcess;
}

/** Launches since the last call, grouped by verb (a drive letter for drive queries). */
export function takeWindowsHelperLaunches(): Record<string, number> {
  const byVerb: Record<string, number> = {};
  for (const verb of launches.splice(0)) byVerb[verb] = (byVerb[verb] ?? 0) + 1;
  return byVerb;
}

/** All launches in a grouped count. */
export function totalLaunches(launches: Record<string, number>): number {
  return Object.values(launches).reduce((sum, count) => sum + count, 0);
}
